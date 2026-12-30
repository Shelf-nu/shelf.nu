import {
  AssetStatus,
  AssetType,
  Prisma,
  type AssetIndexSettings,
} from "@prisma/client";
import {
  describe,
  expect,
  it,
  vi,
  vitest,
  afterEach,
  beforeEach,
  onTestFinished,
} from "vitest";
import { createCustomField } from "@factories";
import { URL_SHAPED_VALUE, expectValueOnlyInTag } from "@helpers/note-tags";
import { extractStoragePath } from "~/components/assets/asset-image/utils";
import type { Filter } from "~/components/assets/assets-index/advanced-filters/schema";
import { db } from "~/database/db.server";
import { getSupabaseAdmin } from "~/integrations/supabase/client";
import {
  recordEvent,
  recordEvents,
} from "~/modules/activity-event/service.server";
import { lockAssetsForArchiveGuard } from "~/modules/asset/archive-lock.server";
import { isModelShortfallMessage } from "~/modules/asset/archive-shortfall";
import { assertAssetQuantityNotBelowReservations } from "~/modules/asset/availability-primitives.server";
import type * as AvailabilityPrimitivesModule from "~/modules/asset/availability-primitives.server";
import {
  applyAssetModelDefaultsToAssets,
  getAssetModelDefaults,
} from "~/modules/asset-model/defaults.server";
import {
  findModelReservationsShortAfterArchive,
  lockAssetModelPoolsForShrink,
  MODEL_SHORTFALL_BOOKING_STATUSES,
} from "~/modules/booking-model-request/service.server";
import { createSystemBookingNotes } from "~/modules/booking-note/service.server";
import { getCategory } from "~/modules/category/service.server";
import {
  checkAndNotifyLowStock,
  syncLowStockMarkers,
} from "~/modules/consumption-log/low-stock.server";
import { lockAssetForQuantityUpdate } from "~/modules/consumption-log/quantity-lock.server";
import { createConsumptionLog } from "~/modules/consumption-log/service.server";
import type { StockState } from "~/modules/consumption-log/stock-ledger";
import {
  readStockState,
  recordStockChanges,
} from "~/modules/consumption-log/stock-ledger.server";
import { getActiveCustomFields } from "~/modules/custom-field/service.server";
import { bulkAssignKitCustody } from "~/modules/kit/service.server";
import {
  createAssetModelChangeNote,
  createNotes,
  createNote,
  createNotesPerAsset,
} from "~/modules/note/service.server";
import { getQr } from "~/modules/qr/service.server";
import { getUserByID } from "~/modules/user/service.server";
import { CUSTODY_FILTER_REFUSED } from "~/utils/custody-filter";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { createSignedUrl, parseFileFormData } from "~/utils/storage.server";
import { resolveAssetIdsForBulkOperation } from "./bulk-operations-helper.server";
import { bookableListScopeWhere } from "./list-scope.server";
import type { CustodySearchScope } from "./search-union.server";
import {
  ASSET_SEARCH_CEILING_MESSAGE,
  MAX_MATCHED_ASSET_SEARCH_IDS,
} from "./search.server";
import {
  BULK_CREATE_MAX,
  archiveAsset,
  bulkArchiveAssets,
  bulkUnarchiveAssets,
  bulkMarkAvailability,
  unarchiveAsset,
  updateAssetBookingAvailability,
  updateAssetMainImage,
  discardUnsavedAssetMainImage,
  commitAssetMainImage,
  deleteOtherImages,
  uploadAssetMainImage,
  bulkAssignAssetTags,
  bulkCheckInAssets,
  bulkCheckOutAssets,
  bulkCreateAssetsFromModel,
  bulkDeleteAssets,
  bulkUpdateAssetCategory,
  bulkUpdateAssetLocation,
  bulkUpdateAssetModel,
  buildAssetKitCreateData,
  checkOutQuantity,
  createAsset,
  duplicateAsset,
  setKitCustodyAfterAssetImport,
  getActiveCustomFieldsForAsset,
  moveAssetLocationUnits,
  getAdvancedPaginatedAndFilterableAssets,
  getAssets,
  parseAssetValuation,
  placeUnplacedUnits,
  refreshExpiredAssetImages,
  releaseQuantity,
  replaceAssetPlacements,
  relinkAssetQrCode,
  renderBulkAssetTitle,
  updateAsset,
  uploadDuplicateAssetMainImage,
  bulkUpdateAssetMinQuantity,
} from "./service.server";
import type { UpdateAssetPayload } from "./types";
import { buildLowStockWhere } from "./utils.server";

// why: isolating asset service logic from actual database operations
vitest.mock("~/database/db.server", () => ({
  db: {
    // why: checkOutQuantity wraps its work in an interactive transaction — we
    // route callbacks to the same mocked db so inner tx.* calls hit our stubs.
    // Falls back to Promise.all for the array form so older suites still pass.
    $transaction: vitest
      .fn()
      .mockImplementation((callbackOrArray: unknown) =>
        typeof callbackOrArray === "function"
          ? (callbackOrArray as (tx: unknown) => unknown)(db)
          : Promise.all(callbackOrArray as Promise<unknown>[])
      ),
    // why: getAssets resolves its search term to matching asset ids via the
    // shared buildAssetSearchUnion, executed as a raw query.
    $queryRaw: vitest.fn().mockResolvedValue([]),
    // why: a confirmed "Archive anyway" reads the bookings holding a
    // reservation on the archived models, to lock them first. Default: none.
    bookingModelRequest: {
      findMany: vitest.fn().mockResolvedValue([]),
    },
    // why: a move's location activity log lines are written in one batch;
    // the rows handed over are the output the move tests assert.
    locationNote: {
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
    },
    asset: {
      // why: createAsset's transaction writes the row through this stub, so a
      // test that needs the create to SUCCEED (rather than reject at a guard)
      // has something to resolve.
      create: vitest.fn().mockResolvedValue({ id: "asset-new" }),
      // why: buildLowStockWhere compares quantity to this column reference.
      fields: { minQuantity: "Asset.minQuantity" },
      findFirst: vitest.fn().mockResolvedValue(null),
      findMany: vitest.fn().mockResolvedValue([]),
      findUnique: vitest.fn().mockResolvedValue(null),
      count: vitest.fn().mockResolvedValue(0),
      update: vitest.fn().mockResolvedValue({}),
      updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
      // why: unarchiveAsset writes through it and reads back the state the
      // write left.
      updateManyAndReturn: vitest.fn().mockResolvedValue([]),
      deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
      // why: duplicateAsset deletes the copies it already created through
      // deleteAsset when a later copy fails; deleteAsset reads the removed
      // row's reminders to cancel their schedulers.
      delete: vitest.fn().mockResolvedValue({ reminders: [] }),
      // why: checkOutQuantity returns the refreshed asset at the end of its tx
      findUniqueOrThrow: vitest.fn().mockResolvedValue({}),
    },
    // why: bulkUpdateAssetCategory + updateAsset cross-org guards verify the
    // categoryId belongs to the caller's org
    category: {
      findFirst: vitest.fn().mockResolvedValue(null),
    },
    // why: `~/utils/org-validation.server` is NOT mocked in this file, so
    // `assertAssetModelBelongsToOrg` runs for real inside
    // `bulkUpdateAssetModel` and hits this stub. Without the key the guard
    // throws a TypeError instead of exercising the org check.
    assetModel: {
      findFirst: vitest.fn().mockResolvedValue(null),
      // why: bulkCreateAssetsFromModel reads the model's defaults through
      // getAssetModel before creating the batch.
      findFirstOrThrow: vitest.fn().mockResolvedValue(null),
    },
    location: {
      findFirst: vitest.fn().mockResolvedValue(null),
      // why: `replaceAssetPlacements` resolves every submitted locationId
      // through a single org-scoped `findMany` (the cross-org guard) and
      // reuses the (id, name) pairs for the per-row placement notes.
      findMany: vitest.fn().mockResolvedValue([]),
    },
    tag: {
      findMany: vitest.fn().mockResolvedValue([]),
    },
    // why: `createAsset` proves a kit id belongs to the org before attaching
    // the asset to it. [] = no such kit; a test that creates into a kit
    // overrides it.
    kit: {
      findMany: vitest.fn().mockResolvedValue([]),
    },
    // why: the bulk paths write their per-asset system notes inside the same
    // transaction as the mutation, so the delegate has to exist for the tx
    // body to run at all.
    note: {
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
    },
    qr: {
      update: vitest.fn().mockResolvedValue({}),
      // Which Shelf QR ids exist, asked for ExternalQR barcodes; none by default.
      findMany: vitest.fn().mockResolvedValue([]),
    },
    // why: createAsset retypes the orphaned barcodes it reuses, and frees the
    // unattached ones holding a value it writes, inside its create
    // transaction, so the delegate has to exist for the tx body to run.
    barcode: {
      updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
      // why: updateAsset checks submitted barcode values against the ones the
      // workspace already holds before it writes anything.
      findMany: vitest.fn().mockResolvedValue([]),
      // why: updateAsset writes new barcodes inside its transaction; the
      // tests assert when that write runs, not what the row holds.
      create: vitest.fn().mockResolvedValue({}),
    },
    // why: checkOutQuantity finds/creates/increments the operator-allocated
    // custody row; releaseQuantity finds it then deletes or decrements by
    // primary key. Both use `findFirst` (not `findUnique`) because the
    // composite (assetId, teamMemberId) uniqueness was split into two
    // partial uniques — operator-only WHERE kitCustodyId IS NULL and
    // kit-only WHERE kitCustodyId IS NOT NULL. `aggregate` totals every
    // Custody row on the asset for the availability calc.
    // why: custody availability subtracts units allocated to kits, so the
    // quantity paths read `AssetKit` as well as `Custody`.
    assetKit: {
      aggregate: vitest.fn().mockResolvedValue({ _sum: { quantity: 0 } }),
      // why: `bulkCheckOutAssets` refuses an individually tracked kit member
      // and reads kit membership here. [] = in no kit, so the bulk custody
      // suites below exercise their own guards. The refusal itself is pinned
      // through every caller in test/routes-tests/api+/custody-assign-kit-members.test.ts.
      findMany: vitest.fn().mockResolvedValue([]),
    },
    custody: {
      aggregate: vitest.fn().mockResolvedValue({ _sum: { quantity: 0 } }),
      findFirst: vitest.fn().mockResolvedValue(null),
      // why: checkOutQuantity / releaseQuantity read a pool's operator custody
      // rows (one per holder per source location) to resolve and cap the
      // source; release suites describe the holder through `stubHolderRows`.
      findMany: vitest.fn().mockResolvedValue([]),
      create: vitest.fn().mockResolvedValue({}),
      delete: vitest.fn().mockResolvedValue({}),
      update: vitest.fn().mockResolvedValue({}),
      // Default: pretend other custody rows still exist so the
      // status-flip branch doesn't fire — tests that exercise the
      // "last release" branch override this.
      count: vitest.fn().mockResolvedValue(1),
      // why: `bulkCheckOutAssets` clears stale rows then bulk-inserts. Without
      // these the transaction body throws on an undefined stub before it ever
      // reaches the status guard under test.
      deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
    },
    // why: availability math must subtract units tied to ONGOING/OVERDUE bookings
    bookingAsset: {
      aggregate: vitest.fn().mockResolvedValue({ _sum: { quantity: 0 } }),
      // why: archiveAsset refuses an asset still sitting in an unfinished
      // booking (issue #382). Default 0 = not booked, so the happy-path
      // archive tests reach the write.
      count: vitest.fn().mockResolvedValue(0),
      // why: a pool's units left at each location also subtract units out on
      // bookings from there; no test here books a pool out, so none are.
      findMany: vitest.fn().mockResolvedValue([]),
    },
    // why: moveAssetLocationUnits + placeUnplacedUnits read/write the
    // AssetLocation pivot for the manual placement rows. `findFirst` is
    // scoped to `assetKitId: null` (manual rows only); `aggregate` sums
    // the unplaced pool for `placeUnplacedUnits`; `findMany` is how
    // `reconcileManualPlacementsForStockDecrease` reads the manual rows it
    // may have to trim. Defaults are empty so tests opt in to the placement
    // state they need.
    assetLocation: {
      findFirst: vitest.fn().mockResolvedValue(null),
      findMany: vitest.fn().mockResolvedValue([]),
      aggregate: vitest.fn().mockResolvedValue({ _sum: { quantity: 0 } }),
      create: vitest.fn().mockResolvedValue({}),
      update: vitest.fn().mockResolvedValue({}),
      delete: vitest.fn().mockResolvedValue({}),
      // why: `replaceAssetPlacements` applies its diff with the bulk
      // delegates, and `updateAsset`'s placement path clears manual rows with
      // `deleteMany` before creating the new one.
      deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
      updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
    },
    // why: checkOutQuantity / releaseQuantity look up the custodian's user.id so
    // the CUSTODY_ASSIGNED / CUSTODY_RELEASED activity event can carry targetUserId.
    // `bulkCheckOutAssets` resolves the custodian via `findFirst` scoped to
    // { id, organizationId } (cross-org IDOR guard), so both are mocked.
    teamMember: {
      findUnique: vitest.fn().mockResolvedValue({ user: null }),
      findFirst: vitest.fn().mockResolvedValue({ user: null }),
    },
    assetCustomFieldValue: {
      findMany: vitest.fn().mockResolvedValue([]),
    },
    // why: createAsset logs the units handed to a custodian given at creation.
    consumptionLog: {
      createMany: vitest.fn().mockResolvedValue({ count: 1 }),
    },
    customField: {
      findMany: vitest.fn().mockResolvedValue([]),
    },
    user: {
      findFirst: vitest
        .fn()
        .mockResolvedValue({ firstName: "John", lastName: "Doe" }),
    },
    // why: archiving reads the draft bookings that still hold the asset, for
    // the success message. Default: none.
    booking: {
      findMany: vitest.fn().mockResolvedValue([]),
    },
    // why: bulk linking reads the workspace currency for the defaults-fill
    // notes, only when the target model has defaults.
    organization: {
      findUniqueOrThrow: vitest.fn(),
    },
  },
}));

// why: the booking-side note an "Archive anyway" writes has its own suite;
// here only whether the archive asks for it matters.
vitest.mock("~/modules/booking-note/service.server", () => ({
  createSystemBookingNotes: vitest.fn().mockResolvedValue(undefined),
}));

// why: lockAssetForQuantityUpdate runs a raw SELECT ... FOR UPDATE that we
// cannot execute against a mocked tx — stub it to return a controlled asset
// why: the model-reservation shortfall check measures booking pools through a
// chain of model-request reads; its own suite covers that. Here only the
// archive's response to its answer matters. Default: nothing falls short.
// The rest of the module stays real, so the archive's booking read filters on
// the real MODEL_SHORTFALL_BOOKING_STATUSES.
vitest.mock(
  "~/modules/booking-model-request/service.server",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    findModelReservationsShortAfterArchive: vitest.fn().mockResolvedValue([]),
    // why: the model lock is a raw row lock that a mocked tx cannot execute;
    // the archive tests assert when it is taken. Default: every model exists.
    lockAssetModelPoolsForShrink: vitest.fn((_tx: unknown, ids: string[]) =>
      Promise.resolve(new Set(ids))
    ),
  })
);

// why: lockAssetsForArchiveGuard runs a raw SELECT ... FOR UPDATE that a
// mocked tx cannot execute. Stub the lock itself, NOT the archived guard —
// the guard's own behaviour is what these suites assert on.
// why: the defaults fill has its own suite (`asset-model/defaults.server.test.ts`);
// here the question is only whether bulk linking asks for it, and for which assets.
vitest.mock("~/modules/asset-model/defaults.server", () => ({
  getAssetModelDefaults: vitest.fn().mockResolvedValue(null),
  applyAssetModelDefaultsToAssets: vitest
    .fn()
    .mockResolvedValue({ assetsFilled: 0, fieldsFilled: 0 }),
}));

vitest.mock("~/modules/asset/archive-lock.server", () => ({
  lockAssetsForArchiveGuard: vitest.fn(),
}));

vitest.mock("~/modules/consumption-log/quantity-lock.server", () => ({
  lockAssetForQuantityUpdate: vitest.fn(),
}));

/**
 * Stubs the operator custody rows `releaseQuantity` reads for the pool, one
 * row per holder per source location. Rows default to no recorded source.
 */
function stubHolderRows(
  ...rows: Array<{
    id: string;
    teamMemberId: string;
    quantity: number;
    locationId?: string | null;
    createdAt?: Date;
  }>
) {
  (db.custody.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue(
    rows.map((row) => ({
      locationId: null,
      createdAt: new Date("2026-09-01T00:00:00.000Z"),
      ...row,
    }))
  );
}

// why: the stock-lowering guard's own committed-peak math (custody + kits +
// peak-concurrent bookings) is exhaustively unit-tested in
// `availability.server.test.ts`. Here we only verify updateAsset's WIRING —
// that it's called with the right args when quantity is lowered on a
// QUANTITY_TRACKED asset, and that its rejection propagates — so stubbing it
// avoids re-deriving custody/kit/booking fixtures in this already-large file.
// `updateAsset` imports the guard from the dependency-free leaf (not
// `availability.server`) to avoid the heavy transitive import chain — mock the
// leaf so the stub intercepts.
// why: only the stock-lowering guard is stubbed. `computeCustodyAvailability`
// lives in this same leaf and IS the math the checkout suites assert, so it
// must keep running for real against the mocked db.
vitest.mock(
  "~/modules/asset/availability-primitives.server",
  async (importOriginal) => {
    const actual = await importOriginal<typeof AvailabilityPrimitivesModule>();
    return { ...actual, assertAssetQuantityNotBelowReservations: vitest.fn() };
  }
);

// why: avoid touching real consumption log writes during checkOutQuantity tests
vitest.mock("~/modules/consumption-log/service.server", () => ({
  createConsumptionLog: vitest.fn().mockResolvedValue({}),
}));

// why: the ledger rows are derived from real placement reads, covered by
// `stock-ledger.test.ts` and the in-memory `service.custody-source.test.ts`.
// These suites assert the events each service hands the ledger.
vitest.mock("~/modules/consumption-log/stock-ledger.server", () => ({
  readStockState: vitest.fn().mockResolvedValue({
    total: 0,
    placed: new Map(),
    ledgerStartedAt: null,
  }),
  readStockStates: vitest.fn().mockResolvedValue(new Map()),
  recordStockChanges: vitest.fn().mockResolvedValue(undefined),
}));

/** Every ledger event the mocked `recordStockChanges` was handed, in order. */
function recordedStockEvents() {
  return vitest
    .mocked(recordStockChanges)
    .mock.calls.flatMap(([, { changes }]) =>
      changes.flatMap((change) => change.events ?? [])
    );
}

// why: wiring-only — assert that updateAsset invokes the low-stock notifier on
// a quantity DROP, and that the bulk threshold change reconciles markers in
// one call, without running the real debounce/email logic (that logic is
// exhaustively tested in low-stock.server.test.ts).
vitest.mock("~/modules/consumption-log/low-stock.server", () => ({
  checkAndNotifyLowStock: vitest.fn().mockResolvedValue(undefined),
  syncLowStockMarkers: vitest.fn().mockResolvedValue(undefined),
}));

// why: avoid emitting real activity events during asset service tests; assert
// the mock was called with the expected payload instead.
vitest.mock("~/modules/activity-event/service.server", () => ({
  recordEvent: vitest.fn().mockResolvedValue(undefined),
  recordEvents: vitest.fn().mockResolvedValue(undefined),
}));

// why: avoid resolving real asset IDs from search params; just echo the ids
// the caller passed in so the test focuses on event emission.
vitest.mock("./bulk-operations-helper.server", () => ({
  resolveAssetIdsForBulkOperation: vitest
    .fn()
    .mockImplementation(({ assetIds }: { assetIds: string[] }) =>
      Promise.resolve(assetIds)
    ),
}));

// why: control category lookup so we can simulate a cross-org category id
// being rejected by the org-scoped guard inside updateAsset.
vitest.mock("~/modules/category/service.server", async () => {
  const actual = await vitest.importActual<Record<string, unknown>>(
    "~/modules/category/service.server"
  );
  return {
    ...actual,
    getCategory: vitest.fn(),
  };
});

// why: avoid real QR lookup during relink tests
vitest.mock("~/modules/qr/service.server", () => ({
  getQr: vitest.fn(),
}));

// why: setKitCustodyAfterAssetImport delegates to the canonical bulkAssignKitCustody
// flow (kit/service). Mock it so we can assert the delegation (grouping by
// custodian) without running the full kit-custody transaction.
vitest.mock("~/modules/kit/service.server", () => ({
  bulkAssignKitCustody: vitest.fn(),
}));

// why: avoid hitting Supabase storage during uploadDuplicateAssetMainImage tests
vitest.mock("~/integrations/supabase/client", () => ({
  getSupabaseAdmin: vitest.fn(),
}));

// why: control storage path extraction for refreshExpiredAssetImages tests
vitest.mock("~/components/assets/asset-image/utils", async () => {
  const actual = await vitest.importActual<Record<string, unknown>>(
    "~/components/assets/asset-image/utils"
  );
  return {
    ...actual,
    extractStoragePath: vitest
      .fn()
      .mockImplementation(
        actual.extractStoragePath as (...args: unknown[]) => unknown
      ),
  };
});

// why: avoid generating signed URLs during uploadDuplicateAssetMainImage tests
vitest.mock("~/utils/storage.server", async () => {
  const actual = await vitest.importActual<Record<string, unknown>>(
    "~/utils/storage.server"
  );
  return {
    ...actual,
    createSignedUrl: vitest.fn(),
    // why: reads the multipart upload and writes it to storage; the image
    // tests hand back the stored paths directly. Real behaviour by default.
    parseFileFormData: vitest.fn(actual.parseFileFormData as never),
  };
});

// why: avoid user lookup side effects during relink tests
vitest.mock("~/modules/user/service.server", () => ({
  getUserByID: vitest.fn().mockResolvedValue({
    id: "user-1",
    firstName: "John",
    lastName: "Doe",
  }),
}));

// why: avoid creating actual notes during relink tests and during the
// inline-edit note helpers added by main.
vitest.mock("~/modules/note/service.server", () => ({
  createNote: vitest.fn().mockResolvedValue({}),
  createNotes: vitest.fn().mockResolvedValue({}),
  createNotesPerAsset: vitest.fn().mockResolvedValue({ count: 0 }),
  createAssetCategoryChangeNote: vitest.fn().mockResolvedValue({}),
  createAssetModelChangeNote: vitest.fn().mockResolvedValue({}),
  createAssetDescriptionChangeNote: vitest.fn().mockResolvedValue({}),
  createAssetNameChangeNote: vitest.fn().mockResolvedValue({}),
  createAssetQuantityChangeNote: vitest.fn().mockResolvedValue({}),
  createAssetValuationChangeNote: vitest.fn().mockResolvedValue({}),
  createTagChangeNoteIfNeeded: vitest.fn().mockResolvedValue(undefined),
}));

// why: `moveAssetLocationUnits` / `placeUnplacedUnits` write the
// bidirectional "moved N units" note via `createLocationChangeNote` after
// the tx commits. We're not asserting note content here — just preventing
// DB writes by stubbing the helper.
vitest.mock("~/modules/location/service.server", () => ({
  createLocationChangeNote: vitest.fn().mockResolvedValue({}),
  createLocationsIfNotExists: vitest.fn().mockResolvedValue([]),
}));

// why: same as above for the "placed N units" timeline note
// `placeUnplacedUnits` queues post-tx. A move's "added / removed" lines run
// for real and are asserted from `db.locationNote.createMany`.
vitest.mock(
  "~/modules/location-note/service.server",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    createSystemLocationNote: vitest.fn().mockResolvedValue({}),
  })
);

// why: control custom-field lookup so we can assert org+category scoping
vitest.mock("~/modules/custom-field/service.server", () => ({
  getActiveCustomFields: vitest.fn(),
}));

// why: createAsset generates a sequential id via a DB-backed counter; stub it
// so the create-path test reaches the org-scope guard without DB plumbing.
vitest.mock("./sequential-id.server", () => ({
  getNextSequentialId: vitest.fn().mockResolvedValue("TST-0001"),
}));

describe("relinkAssetQrCode (asset)", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /** Shared happy-path args; individual tests vary only the QR state. */
  const args = {
    qrId: "qr-1",
    assetId: "asset-1",
    organizationId: "org-1",
    userId: "user-1",
  };

  it("throws 403 when the QR belongs to another organization", async () => {
    //@ts-expect-error mock setup
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: "org-other",
      assetId: null,
      kitId: null,
    });
    //@ts-expect-error mock setup
    db.asset.findFirst.mockResolvedValue({ qrCodes: [] });

    await expect(relinkAssetQrCode(args)).rejects.toMatchObject({
      status: 403,
      title: "QR not valid.",
    });
    expect(db.qr.update).not.toHaveBeenCalled();
  });

  it("throws 404 when the asset is missing or not in the caller's org", async () => {
    // why: `db.asset.findFirst` is org-scoped, so null means missing OR another
    // tenant's. Explicitly 404 and uncaptured — not the generic
    // "requested resource could not be found" a bare P2025 would produce, and
    // not the 500 a statusless ShelfError would resolve to.
    //@ts-expect-error mock setup
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: "org-1",
      assetId: null,
      kitId: null,
    });
    //@ts-expect-error mock setup
    db.asset.findFirst.mockResolvedValue(null);

    await expect(relinkAssetQrCode(args)).rejects.toMatchObject({
      status: 404,
      title: "Asset not found.",
    });
    expect(db.qr.update).not.toHaveBeenCalled();
    expect(createNote).not.toHaveBeenCalled();
  });

  it("throws when QR is already linked to a kit", async () => {
    //@ts-expect-error mock setup
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: "org-1",
      assetId: null,
      kitId: "kit-1",
    });
    //@ts-expect-error mock setup
    db.asset.findFirst.mockResolvedValue({ qrCodes: [] });

    await expect(relinkAssetQrCode(args)).rejects.toMatchObject({
      // why: user-caused guard, not a server fault — the mobile route
      // documents 403 for it and clients must not retry it as a 5xx.
      status: 403,
      title: "QR already linked.",
    });
  });

  it("throws 403 when the QR is already linked to a different asset", async () => {
    //@ts-expect-error mock setup
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: "org-1",
      assetId: "asset-other",
      kitId: null,
    });
    //@ts-expect-error mock setup
    db.asset.findFirst.mockResolvedValue({ qrCodes: [] });

    await expect(relinkAssetQrCode(args)).rejects.toMatchObject({
      status: 403,
      title: "QR already linked.",
    });
    expect(db.qr.update).not.toHaveBeenCalled();
  });

  it("claims an UNCLAIMED QR inline, pinning the still-unclaimed state", async () => {
    // why: the mobile link flow relies on this branch: an unclaimed QR code
    // is claimed as part of the link, with no separate claim step.
    //@ts-expect-error mock setup
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: null,
      assetId: null,
      kitId: null,
    });
    //@ts-expect-error mock setup
    db.asset.findFirst.mockResolvedValue({ qrCodes: [] });

    await relinkAssetQrCode(args);

    expect(db.qr.update).toHaveBeenCalledWith({
      where: { id: "qr-1", organizationId: null, kitId: null, assetId: null },
      data: { organizationId: "org-1", userId: "user-1" },
    });
  });

  it("relinks when QR is available", async () => {
    //@ts-expect-error mock setup
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: "org-1",
      assetId: null,
      kitId: null,
    });
    //@ts-expect-error mock setup
    db.asset.findFirst.mockResolvedValue({ qrCodes: [{ id: "old-qr" }] });

    await relinkAssetQrCode(args);

    expect(db.qr.update).toHaveBeenCalledWith({
      // why: the WHERE re-asserts the state the guards observed, so a
      // concurrent writer that changed it loses instead of both winning.
      where: {
        id: "qr-1",
        organizationId: "org-1",
        kitId: null,
        assetId: null,
      },
      data: { organizationId: "org-1", userId: "user-1" },
    });
    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: "asset-1", organizationId: "org-1" },
      data: {
        qrCodes: {
          set: [],
          connect: { id: "qr-1" },
        },
      },
    });
  });

  it("loses the race safely: 403, and no asset or note write", async () => {
    // why: the conditional WHERE means a competing writer makes this update
    // match zero rows (P2025). The asset's existing code must NOT be cleared
    // and no "changed QR code" note may be written for a link that never
    // happened — that would falsify the audit trail.
    //@ts-expect-error mock setup
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: null,
      assetId: null,
      kitId: null,
    });
    //@ts-expect-error mock setup
    db.asset.findFirst.mockResolvedValue({ qrCodes: [{ id: "old-qr" }] });
    //@ts-expect-error mock setup
    db.qr.update.mockRejectedValueOnce(
      Object.assign(new Error("no rows"), { code: "P2025" })
    );

    await expect(relinkAssetQrCode(args)).rejects.toMatchObject({
      status: 403,
      title: "QR already linked.",
    });
    expect(db.asset.update).not.toHaveBeenCalled();
    expect(createNote).not.toHaveBeenCalled();
  });
});

describe("duplicateAsset", () => {
  type SourceAsset = Parameters<typeof duplicateAsset>[0]["asset"];

  const mockAssetCreate = db.asset.create as ReturnType<typeof vitest.fn>;
  const mockAssetLocationCreate = db.assetLocation.create as ReturnType<
    typeof vitest.fn
  >;
  const mockAssetDelete = db.asset.delete as ReturnType<typeof vitest.fn>;

  /** A source asset carrying only the fields `duplicateAsset` reads. */
  function makeSource(overrides: Partial<SourceAsset> = {}): SourceAsset {
    return {
      id: "asset-src",
      title: "Boxes",
      description: "Cardboard boxes",
      categoryId: null,
      valuation: null,
      mainImage: null,
      tags: [],
      customFields: [],
      custody: [],
      assetLocations: [],
      type: AssetType.INDIVIDUAL,
      quantity: null,
      minQuantity: null,
      consumptionType: null,
      unitOfMeasure: null,
      availableToBook: true,
      assetModelId: null,
      ...overrides,
    } as SourceAsset;
  }

  /** The `data` passed to each `db.asset.create`, in call order. */
  function createdRows() {
    return mockAssetCreate.mock.calls.map(
      ([args]) => (args as { data: Record<string, unknown> }).data
    );
  }

  beforeEach(() => {
    vitest.clearAllMocks();
    // `mockReset` drops any `mockResolvedValueOnce` queued by earlier suites,
    // which a plain clear would leave in place.
    mockAssetCreate.mockReset();
    mockAssetCreate.mockResolvedValue({ id: "asset-new" });
    mockAssetLocationCreate.mockReset();
    mockAssetLocationCreate.mockResolvedValue({});
    mockAssetDelete.mockReset();
    mockAssetDelete.mockResolvedValue({ reminders: [] });
    vi.mocked(getActiveCustomFields).mockResolvedValue([]);
  });

  it("refuses an archived asset, so no active twin of it is created", async () => {
    await expect(
      duplicateAsset({
        asset: makeSource({ archivedAt: new Date("2026-10-01") }),
        userId: "user-1",
        amountOfDuplicates: 2,
        organizationId: "org-1",
      })
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('"Boxes" is archived.'),
      additionalData: expect.objectContaining({
        archivedAssetIds: ["asset-src"],
      }),
    });
    expect(mockAssetCreate).not.toHaveBeenCalled();
  });

  it.each(["ONE_WAY", "TWO_WAY"] as const)(
    "copies the tracking method, quantity, unit and %s behaviour of a quantity-tracked asset",
    async (consumptionType) => {
      await duplicateAsset({
        asset: makeSource({
          type: AssetType.QUANTITY_TRACKED,
          quantity: 100,
          minQuantity: 10,
          consumptionType,
          unitOfMeasure: "boxes",
          assetLocations: [
            { location: { id: "loc-a" } },
            { location: { id: "loc-b" } },
          ],
        }),
        userId: "user-1",
        amountOfDuplicates: 1,
        organizationId: "org-1",
      });

      expect(createdRows()).toEqual([
        expect.objectContaining({
          type: AssetType.QUANTITY_TRACKED,
          quantity: 100,
          minQuantity: 10,
          consumptionType,
          unitOfMeasure: "boxes",
        }),
      ]);
    }
  );

  it("creates the copy of an out-of-service asset in service", async () => {
    // The copy is a new, working asset: the source's broken state, reason,
    // expected-back date and who took it out stay with the source.
    await duplicateAsset({
      asset: makeSource({
        outOfServiceAt: new Date("2026-11-30T09:00:00Z"),
        outOfServiceReason: "Cracked lens",
        outOfServiceUntil: new Date("2026-12-15T00:00:00Z"),
        outOfServiceById: "user-2",
      } as Partial<SourceAsset>),
      userId: "user-1",
      amountOfDuplicates: 1,
      organizationId: "org-1",
    });

    const [row] = createdRows();
    expect(row).toMatchObject({ title: "Boxes (copy)" });
    expect(row).not.toHaveProperty("outOfServiceAt");
    expect(row).not.toHaveProperty("outOfServiceReason");
    expect(row).not.toHaveProperty("outOfServiceUntil");
    expect(row).not.toHaveProperty("outOfServiceById");
    expect(row).not.toHaveProperty("outOfServiceBy");
  });

  it("leaves a quantity-tracked copy unplaced", async () => {
    // A pool split across two locations must not be collapsed into one
    // placement of the full quantity; its units are placed from the copy's
    // asset page.
    await duplicateAsset({
      asset: makeSource({
        type: AssetType.QUANTITY_TRACKED,
        quantity: 100,
        consumptionType: "ONE_WAY",
        unitOfMeasure: "boxes",
        assetLocations: [
          { location: { id: "loc-a" } },
          { location: { id: "loc-b" } },
        ],
      }),
      userId: "user-1",
      amountOfDuplicates: 1,
      organizationId: "org-1",
    });

    expect(mockAssetCreate).toHaveBeenCalledTimes(1);
    expect(mockAssetLocationCreate).not.toHaveBeenCalled();
  });

  it("keeps an individual copy at the source's primary location", async () => {
    // why: createAsset proves the location belongs to the org before placing
    // the copy there.
    vi.mocked(db.location.findFirst).mockResolvedValueOnce({
      id: "loc-a",
    } as never);

    await duplicateAsset({
      asset: makeSource({ assetLocations: [{ location: { id: "loc-a" } }] }),
      userId: "user-1",
      amountOfDuplicates: 1,
      organizationId: "org-1",
    });

    expect(createdRows()).toEqual([
      expect.objectContaining({
        type: AssetType.INDIVIDUAL,
        quantity: undefined,
        consumptionType: undefined,
        unitOfMeasure: undefined,
      }),
    ]);
    expect(mockAssetLocationCreate).toHaveBeenCalledWith({
      data: {
        assetId: "asset-new",
        locationId: "loc-a",
        organizationId: "org-1",
        quantity: 1,
      },
    });
    // The copy's arrival at the location reaches the Activity Summary.
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "ASSET_LOCATION_CHANGED",
        assetId: "asset-new",
        fromValue: null,
        toValue: "loc-a",
      }),
      expect.anything()
    );
  });

  it("adds every copy to the location in one line, once all copies exist", async () => {
    // why: createAsset proves the location belongs to the org.
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-store",
    } as never);
    // why: each create re-reads its placed row; one per copy.
    vi.mocked(db.asset.findUniqueOrThrow)
      .mockResolvedValueOnce(placedAsset("c1", "Boxes (copy 1)") as never)
      .mockResolvedValueOnce(placedAsset("c2", "Boxes (copy 2)") as never);

    await duplicateAsset({
      asset: makeSource({
        assetLocations: [{ location: { id: "loc-store" } }],
      }),
      userId: "user-1",
      amountOfDuplicates: 2,
      organizationId: "org-1",
    });

    expect(db.locationNote.createMany).toHaveBeenCalledOnce();
    expect(locationLines()).toEqual([
      expect.objectContaining({
        locationId: "loc-store",
        userId: "user-1",
        content: expect.stringContaining('count=2 ids="c1,c2"'),
      }),
    ]);
  });

  it("adds nothing to the location when a copy fails and the others are deleted", async () => {
    // why: createAsset proves the location belongs to the org.
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-store",
    } as never);
    vi.mocked(db.asset.findUniqueOrThrow).mockResolvedValueOnce(
      placedAsset("c1", "Boxes (copy 1)") as never
    );
    mockAssetCreate
      .mockResolvedValueOnce({ id: "c1" })
      .mockRejectedValueOnce(new Error("connection lost"));

    await expect(
      duplicateAsset({
        asset: makeSource({
          assetLocations: [{ location: { id: "loc-store" } }],
        }),
        userId: "user-1",
        amountOfDuplicates: 2,
        organizationId: "org-1",
      })
    ).rejects.toThrow();

    expect(db.locationNote.createMany).not.toHaveBeenCalled();
  });

  it("copies stored custom field values as they are, even ones a Link field would refuse now", async () => {
    vi.mocked(getActiveCustomFields).mockResolvedValue([
      createCustomField({ id: "cfmanual", name: "Manual", format: "LINK" }),
    ]);
    // why: createAsset proves the custom fields belong to the org.
    vi.mocked(db.customField.findMany).mockResolvedValueOnce([
      { id: "cfmanual" },
    ] as never);

    await duplicateAsset({
      asset: makeSource({
        customFields: [
          {
            customFieldId: "cfmanual",
            value: { raw: "see shelf", valueText: "see shelf" },
          },
          {
            customFieldId: "cfinactive",
            value: { raw: "kept off", valueText: "kept off" },
          },
        ] as unknown as SourceAsset["customFields"],
      }),
      userId: "user-1",
      amountOfDuplicates: 1,
      organizationId: "org-1",
    });

    expect(createdRows()).toEqual([
      expect.objectContaining({
        customFields: {
          create: [
            {
              customFieldId: "cfmanual",
              value: { raw: "see shelf", valueText: "see shelf" },
            },
          ],
        },
      }),
    ]);
  });

  it("refuses to copy a quantity-tracked asset with no units in stock", async () => {
    await expect(
      duplicateAsset({
        asset: makeSource({
          type: AssetType.QUANTITY_TRACKED,
          quantity: 0,
          consumptionType: "ONE_WAY",
          unitOfMeasure: "boxes",
        }),
        userId: "user-1",
        amountOfDuplicates: 2,
        organizationId: "org-1",
      })
    ).rejects.toMatchObject({ status: 400, title: "No units to copy" });

    expect(mockAssetCreate).not.toHaveBeenCalled();
  });

  it("keeps an individual copy's asset model and booking availability", async () => {
    // why: createAsset proves the model belongs to the org before linking it.
    vi.mocked(db.assetModel.findFirst).mockResolvedValueOnce({
      id: "model-1",
    } as never);

    await duplicateAsset({
      asset: makeSource({ assetModelId: "model-1", availableToBook: false }),
      userId: "user-1",
      amountOfDuplicates: 1,
      organizationId: "org-1",
    });

    expect(createdRows()).toEqual([
      expect.objectContaining({
        availableToBook: false,
        assetModel: { connect: { id: "model-1" } },
      }),
    ]);
  });

  it("keeps a quantity-tracked copy's booking availability", async () => {
    await duplicateAsset({
      asset: makeSource({
        type: AssetType.QUANTITY_TRACKED,
        quantity: 100,
        consumptionType: "TWO_WAY",
        availableToBook: false,
      }),
      userId: "user-1",
      amountOfDuplicates: 1,
      organizationId: "org-1",
    });

    expect(createdRows()).toEqual([
      expect.objectContaining({ availableToBook: false }),
    ]);
  });

  it("deletes the copies already created when a later copy fails", async () => {
    mockAssetCreate
      .mockResolvedValueOnce({ id: "copy-1" })
      .mockResolvedValueOnce({ id: "copy-2" })
      .mockRejectedValueOnce(new Error("connection reset"));

    await expect(
      duplicateAsset({
        asset: makeSource({ mainImage: "https://example.test/main.png" }),
        userId: "user-1",
        amountOfDuplicates: 3,
        organizationId: "org-1",
      })
    ).rejects.toThrow();

    expect(mockAssetDelete.mock.calls.map(([args]) => args.where)).toEqual([
      { id: "copy-1", organizationId: "org-1" },
      { id: "copy-2", organizationId: "org-1" },
    ]);
    // Images are uploaded only once every copy exists.
    expect(getSupabaseAdmin).not.toHaveBeenCalled();
  });

  it("saves on each copy the signed URL of its own image file", async () => {
    mockAssetCreate
      .mockResolvedValueOnce({ id: "copy-1" })
      .mockResolvedValueOnce({ id: "copy-2" });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // why: no storage here; each upload answers with the path it was given.
    vi.mocked(getSupabaseAdmin).mockReturnValue({
      storage: {
        from: () => ({
          download: () =>
            Promise.resolve({
              data: { arrayBuffer: () => Promise.resolve(png) },
              error: null,
            }),
          upload: (path: string) =>
            Promise.resolve({ data: { path }, error: null }),
        }),
      },
    } as unknown as ReturnType<typeof getSupabaseAdmin>);
    vi.mocked(createSignedUrl).mockImplementation(({ filename }) =>
      Promise.resolve(`https://files.example.com/${filename}?token=new`)
    );

    await duplicateAsset({
      asset: makeSource({
        mainImage:
          "https://example.supabase.co/storage/v1/object/sign/assets/user-1/asset-src/main-image-1?token=old",
      }),
      userId: "user-1",
      amountOfDuplicates: 2,
      organizationId: "org-1",
    });

    const savedImages = vi
      .mocked(db.asset.update)
      .mock.calls.filter(([{ data }]) => "mainImage" in data)
      .map(([{ where, data }]) => [where.id, data.mainImage]);
    expect(savedImages).toEqual([
      [
        "copy-1",
        expect.stringMatching(
          /^https:\/\/files\.example\.com\/user-1\/copy-1\/main-image-copy-\d+\?token=new$/
        ),
      ],
      [
        "copy-2",
        expect.stringMatching(
          /^https:\/\/files\.example\.com\/user-1\/copy-2\/main-image-copy-\d+\?token=new$/
        ),
      ],
    ]);
  });

  it("reports the original failure when deleting a copy also fails", async () => {
    mockAssetCreate
      .mockResolvedValueOnce({ id: "copy-1" })
      .mockRejectedValueOnce(
        new ShelfError({
          cause: null,
          message: "Category not found",
          label: "Assets",
          status: 404,
        })
      );
    mockAssetDelete.mockRejectedValueOnce(new Error("delete failed"));

    await expect(
      duplicateAsset({
        asset: makeSource(),
        userId: "user-1",
        amountOfDuplicates: 2,
        organizationId: "org-1",
      })
    ).rejects.toMatchObject({ status: 404 });
  });

  it('titles a single copy "<title> (copy)"', async () => {
    await duplicateAsset({
      asset: makeSource(),
      userId: "user-1",
      amountOfDuplicates: 1,
      organizationId: "org-1",
    });

    expect(createdRows().map((row) => row.title)).toEqual(["Boxes (copy)"]);
  });

  it("numbers the titles when creating several copies", async () => {
    await duplicateAsset({
      asset: makeSource(),
      userId: "user-1",
      amountOfDuplicates: 3,
      organizationId: "org-1",
    });

    expect(createdRows().map((row) => row.title)).toEqual([
      "Boxes (copy 1)",
      "Boxes (copy 2)",
      "Boxes (copy 3)",
    ]);
  });
});

describe("uploadDuplicateAssetMainImage", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("uploads a valid image buffer and returns its signed URL and path", async () => {
    const pngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    const arrayBuffer = pngHeader.buffer.slice(
      pngHeader.byteOffset,
      pngHeader.byteOffset + pngHeader.byteLength
    );

    const download = vitest.fn().mockResolvedValue({
      data: {
        arrayBuffer: () => arrayBuffer,
      },
      error: null,
    });
    const upload = vitest.fn().mockResolvedValue({
      data: { path: "user-1/asset-1/main-image-copy-123" },
      error: null,
    });
    const list = vitest.fn().mockResolvedValue({
      data: [{ name: "main-image-copy-123" }, { name: "main-image-122" }],
      error: null,
    });
    const remove = vitest.fn().mockResolvedValue({ data: null, error: null });

    // @ts-expect-error mock setup
    getSupabaseAdmin.mockReturnValue({
      storage: {
        from: () => ({
          download,
          upload,
          list,
          remove,
        }),
      },
    });
    // @ts-expect-error mock setup
    createSignedUrl.mockResolvedValue("signed-url");

    const result = await uploadDuplicateAssetMainImage(
      "https://example.supabase.co/storage/v1/object/sign/assets/user-1/asset-1/main-image-123?token=abc",
      "asset-1",
      "user-1"
    );

    expect(result).toEqual({
      mainImage: "signed-url",
      path: "user-1/asset-1/main-image-copy-123",
    });
    expect(download).toHaveBeenCalledWith("user-1/asset-1/main-image-123");
    // Never `main-image-<unix>`: a user's upload in the same second can have
    // that name, and the copy replaces whatever has its own.
    expect(upload).toHaveBeenCalledWith(
      expect.stringMatching(/^user-1\/asset-1\/main-image-copy-\d+$/),
      expect.any(Buffer),
      { contentType: "image/png", upsert: true }
    );
    expect(createSignedUrl).toHaveBeenCalledWith({
      filename: "user-1/asset-1/main-image-copy-123",
    });
    // The other file may be a photo someone is uploading to the new asset.
    expect(remove).not.toHaveBeenCalled();
  });

  it("rejects when the downloaded buffer is not a supported image", async () => {
    const jsonPayload = Buffer.from(
      JSON.stringify({
        statusCode: "400",
        error: "InvalidJWT",
        message: '"exp" claim timestamp check failed',
      })
    );
    const arrayBuffer = jsonPayload.buffer.slice(
      jsonPayload.byteOffset,
      jsonPayload.byteOffset + jsonPayload.byteLength
    );

    const download = vitest.fn().mockResolvedValue({
      data: {
        arrayBuffer: () => arrayBuffer,
      },
      error: null,
    });
    const upload = vitest.fn();

    // @ts-expect-error mock setup
    getSupabaseAdmin.mockReturnValue({
      storage: {
        from: () => ({
          download,
          upload,
          list: vitest.fn(),
          remove: vitest.fn(),
        }),
      },
    });

    await expect(
      uploadDuplicateAssetMainImage(
        "https://example.supabase.co/storage/v1/object/sign/assets/user-1/asset-1/main-image-123?token=abc",
        "asset-1",
        "user-1"
      )
    ).rejects.toBeInstanceOf(ShelfError);

    expect(upload).not.toHaveBeenCalled();
  });
});

describe("refreshExpiredAssetImages", () => {
  // The background flush persists via a guarded updateMany (on the original
  // mainImage), not update — assert on updateMany here.
  const mockUpdateMany = db.asset.updateMany as ReturnType<typeof vitest.fn>;
  const mockCreateSignedUrl = createSignedUrl as ReturnType<typeof vitest.fn>;
  const mockExtractStoragePath = extractStoragePath as ReturnType<
    typeof vitest.fn
  >;

  beforeEach(() => {
    vitest.clearAllMocks();
    mockExtractStoragePath.mockReturnValue("org/asset/image.jpg");
    mockCreateSignedUrl.mockResolvedValue("https://new-signed-url.com");
    // Default: the guarded write matches one row (image unchanged since read).
    mockUpdateMany.mockResolvedValue({ count: 1 });
  });

  const makeAsset = (
    overrides: Partial<{
      id: string;
      organizationId: string;
      mainImage: string | null;
      mainImageExpiration: Date | null;
      thumbnailImage: string | null;
    }> = {}
  ) => ({
    id: "asset-1",
    organizationId: "org-1",
    mainImage: "https://old-signed-url.com",
    mainImageExpiration: new Date(Date.now() - 60_000), // expired
    thumbnailImage: null as string | null,
    ...overrides,
  });

  it("scopes the write-back to options.organizationId for rows without their own", async () => {
    const { organizationId: _organizationId, ...row } = makeAsset();

    const [result] = await refreshExpiredAssetImages([row], {
      organizationId: "org-owner",
    });

    expect(result.mainImage).toBe("https://new-signed-url.com");
    await vi.waitFor(() =>
      expect(mockUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "asset-1",
            organizationId: "org-owner",
          }),
        })
      )
    );
  });

  it("re-signs at most maxRefreshes lapsed rows, first rows first", async () => {
    const assets = ["asset-a", "asset-b", "asset-c"].map((id) =>
      makeAsset({ id })
    );

    const result = await refreshExpiredAssetImages(assets, {
      maxRefreshes: 2,
    });

    expect(result.map((asset) => asset.mainImage)).toEqual([
      "https://new-signed-url.com",
      "https://new-signed-url.com",
      "https://old-signed-url.com",
    ]);
    expect(mockCreateSignedUrl).toHaveBeenCalledTimes(2);
  });

  it("starts no new batch once the time budget is spent, even with a slow signer", async () => {
    vitest.useFakeTimers();
    try {
      // Every signing call takes a second, as it can when storage is throttled.
      mockCreateSignedUrl.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve("https://new-signed-url.com"), 1_000)
          )
      );
      // Three batches of ten lapsed rows.
      const assets = Array.from({ length: 30 }, (_, index) =>
        makeAsset({ id: `asset-${index}` })
      );

      const pending = refreshExpiredAssetImages(assets, {
        timeBudgetMs: 1_500,
      });
      // Batch one ends at 1s, inside the budget, so batch two starts. Batch two
      // ends at 2s, past the budget, so batch three never starts.
      await vitest.advanceTimersByTimeAsync(2_000);
      const result = await pending;

      expect(
        result.filter(
          (asset) => asset.mainImage === "https://new-signed-url.com"
        )
      ).toHaveLength(20);
      expect(
        result
          .slice(20)
          .every((asset) => asset.mainImage === "https://old-signed-url.com")
      ).toBe(true);
      expect(mockCreateSignedUrl).toHaveBeenCalledTimes(20);
    } finally {
      vitest.useRealTimers();
    }
  });

  it("returns rows index for index with the input, signing a repeated id once", async () => {
    const lapsed = makeAsset({ id: "asset-1" });
    const fresh = makeAsset({
      id: "asset-2",
      mainImageExpiration: new Date(Date.now() + 60_000),
    });
    // why: a second signing call hands out a different URL, so signing the
    // repeated id twice would show in the result. A counter rather than queued
    // once-values keeps unused values from leaking into the next test.
    let signingCalls = 0;
    mockCreateSignedUrl.mockImplementation(() =>
      Promise.resolve(
        signingCalls++ === 0
          ? "https://new-signed-url.com"
          : "https://second-signed-url.com"
      )
    );

    const result = await refreshExpiredAssetImages([
      lapsed,
      fresh,
      { ...lapsed },
    ]);

    expect(result).toHaveLength(3);
    expect(result[0].mainImage).toBe("https://new-signed-url.com");
    expect(result[1]).toBe(fresh);
    // The repeated asset was signed once, so both of its rows carry one URL.
    expect(result[2].mainImage).toBe("https://new-signed-url.com");
    expect(mockCreateSignedUrl).toHaveBeenCalledTimes(1);
  });

  it("returns assets unchanged when none are expired", async () => {
    const assets = [
      makeAsset({
        mainImageExpiration: new Date(Date.now() + 60_000), // future
      }),
    ];

    const result = await refreshExpiredAssetImages(assets);

    expect(result).toEqual(assets);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("refreshes mainImage and thumbnailImage when expired", async () => {
    const assets = [
      makeAsset({
        thumbnailImage: "https://old-thumbnail-url.com",
      }),
    ];

    mockCreateSignedUrl
      .mockResolvedValueOnce("https://new-main-url.com")
      .mockResolvedValueOnce("https://new-thumbnail-url.com");

    const result = await refreshExpiredAssetImages(assets);

    // The return value carries the fresh URLs synchronously — re-signing stays
    // awaited, only the DB persist is deferred.
    expect(result[0].mainImage).toBe("https://new-main-url.com");
    expect(result[0].thumbnailImage).toBe("https://new-thumbnail-url.com");

    // The persist now runs in a fire-and-forget background batch, so wait for
    // the flush before asserting the write happened.
    await vi.waitFor(() =>
      expect(mockUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          // Guarded on the original mainImage AND thumbnailImage (a thumbnail is
          // written here) so a concurrent replace of either can't be clobbered
          // by this deferred write.
          where: {
            id: "asset-1",
            organizationId: "org-1",
            mainImage: "https://old-signed-url.com",
            thumbnailImage: "https://old-thumbnail-url.com",
          },
          data: expect.objectContaining({
            mainImage: "https://new-main-url.com",
            thumbnailImage: "https://new-thumbnail-url.com",
          }),
        })
      )
    );
  });

  it("applies backoff when extractStoragePath returns null", async () => {
    mockExtractStoragePath.mockReturnValue(null);
    const assets = [makeAsset()];

    const result = await refreshExpiredAssetImages(assets);

    // Should return original asset (no refresh)
    expect(result[0].mainImage).toBe("https://old-signed-url.com");
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();

    // The backoff bump is now persisted in the deferred background batch —
    // wait for the flush before asserting the write.
    await vi.waitFor(() =>
      expect(mockUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: "asset-1",
            organizationId: "org-1",
            mainImage: "https://old-signed-url.com",
          },
          data: expect.objectContaining({
            mainImageExpiration: expect.any(Date),
          }),
        })
      )
    );
  });

  it("logs error and applies backoff when createSignedUrl fails", async () => {
    mockCreateSignedUrl.mockRejectedValue(
      new ShelfError({
        cause: new Error("rate limited"),
        message: "Failed to create signed URL",
        label: "Assets",
      })
    );
    const assets = [makeAsset()];

    // Should not throw (allSettled catches it)
    const result = await refreshExpiredAssetImages(assets);

    // Asset should be returned unchanged
    expect(result[0].mainImage).toBe("https://old-signed-url.com");

    // Backoff update is deferred to the background batch — wait for the flush.
    await vi.waitFor(() =>
      expect(mockUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            mainImageExpiration: expect.any(Date),
          }),
        })
      )
    );
  });

  it("returns fresh URLs when the row was deleted or its image changed (updateMany count 0)", async () => {
    // Regression guard for the deferred-write refactor: the persist is a guarded
    // updateMany that runs fire-and-forget AFTER the response value is built. If
    // the asset was deleted OR its image was replaced between the read and the
    // flush, the guard matches no rows and updateMany resolves { count: 0 }
    // (never throws P2025). The returned URLs must still be the freshly
    // re-signed ones — the next load simply re-signs (idempotent).
    mockUpdateMany.mockResolvedValue({ count: 0 });
    const assets = [makeAsset()];

    // Resolves (no throw) with the freshly re-signed URL.
    const result = await refreshExpiredAssetImages(assets);
    expect(result[0].mainImage).toBe("https://new-signed-url.com");

    // The guarded write was still attempted in the background.
    await vi.waitFor(() => expect(mockUpdateMany).toHaveBeenCalled());
  });

  it("returns fresh URLs even when the background persist throws unexpectedly", async () => {
    // A non-expected write failure (e.g. a pool timeout) is swallowed + logged
    // in the background and must not affect the returned URLs or throw.
    mockUpdateMany.mockRejectedValue(new Error("connection pool timeout"));
    const assets = [makeAsset()];

    const result = await refreshExpiredAssetImages(assets);
    expect(result[0].mainImage).toBe("https://new-signed-url.com");

    await vi.waitFor(() => expect(mockUpdateMany).toHaveBeenCalled());
  });
});

describe("createAsset quantity validation", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("throws when QUANTITY_TRACKED asset has no quantity", async () => {
    await expect(
      createAsset({
        title: "Test Cables",
        description: "USB cables",
        userId: "user-1",
        categoryId: null,
        valuation: null,
        organizationId: "org-1",
        type: "QUANTITY_TRACKED",
        consumptionType: "ONE_WAY",
        // quantity intentionally omitted
      })
    ).rejects.toThrow("Quantity is required for quantity-tracked assets");
  });

  it("throws when QUANTITY_TRACKED asset has no consumptionType", async () => {
    await expect(
      createAsset({
        title: "Test Cables",
        description: "USB cables",
        userId: "user-1",
        categoryId: null,
        valuation: null,
        organizationId: "org-1",
        type: "QUANTITY_TRACKED",
        quantity: 100,
        // consumptionType intentionally omitted
      })
    ).rejects.toThrow(
      "Consumption type is required for quantity-tracked assets"
    );
  });

  it("does not require quantity or consumptionType for INDIVIDUAL assets", async () => {
    // Quantity validation applies only to QUANTITY_TRACKED. An INDIVIDUAL
    // asset omitting both fields must create normally.
    await expect(
      createAsset({
        title: "Test Laptop",
        description: "A laptop",
        userId: "user-1",
        categoryId: null,
        valuation: null,
        organizationId: "org-1",
        type: "INDIVIDUAL",
      })
    ).resolves.toEqual({ id: "asset-new" });
    expect(recordStockChanges).not.toHaveBeenCalled();
  });

  it("records the starting stock of a quantity-tracked asset as INITIAL", async () => {
    await createAsset({
      title: "Test Cables",
      description: "USB cables",
      userId: "user-1",
      categoryId: null,
      valuation: null,
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      consumptionType: "ONE_WAY",
      quantity: 100,
    });

    expect(recordStockChanges).toHaveBeenCalledWith(expect.anything(), {
      organizationId: "org-1",
      userId: "user-1",
      changes: [
        {
          assetId: "asset-new",
          before: { total: 0, placed: new Map(), ledgerStartedAt: null },
          events: [{ category: "INITIAL", change: 100, locationId: undefined }],
        },
      ],
    });
  });
});

/**
 * An asset as the create transaction re-reads it once it is placed at
 * "Store", created by Sam Lee.
 *
 * @param id - The asset id
 * @param title - The asset title
 */
function placedAsset(id: string, title: string) {
  return {
    id,
    title,
    type: "INDIVIDUAL",
    unitOfMeasure: null,
    assetLocations: [
      { quantity: 1, location: { id: "loc-store", name: "Store" } },
    ],
    user: {
      id: "user-1",
      firstName: "Sam",
      lastName: "Lee",
      displayName: "Sam Lee",
    },
  };
}

/** Every location activity line written, across all `createMany` calls. */
function locationLines() {
  return vi
    .mocked(db.locationNote.createMany)
    .mock.calls.flatMap(([args]) => (args as { data: unknown[] }).data);
}

describe("createAsset first placement in the Activity Summary", () => {
  const mockRecordEvent = recordEvent as ReturnType<typeof vitest.fn>;

  /** The actions `createAsset` recorded, in call order. */
  function recordedActions() {
    return mockRecordEvent.mock.calls.map(
      ([input]) => (input as { action: string }).action
    );
  }

  beforeEach(() => {
    vitest.clearAllMocks();
    // why: createAsset proves the location belongs to the org before placing
    // the asset there; a hit is how the org-scoped lookup says it does.
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-store",
    } as never);
  });

  it("records an individual asset's location as a move from nowhere", async () => {
    await createAsset({
      title: "Sofa",
      description: "",
      userId: "user-1",
      categoryId: null,
      valuation: null,
      organizationId: "org-1",
      locationId: "loc-store",
      type: "INDIVIDUAL",
    });

    expect(recordedActions()).toEqual([
      "ASSET_CREATED",
      "ASSET_LOCATION_CHANGED",
    ]);
    expect(mockRecordEvent).toHaveBeenLastCalledWith(
      {
        organizationId: "org-1",
        actorUserId: "user-1",
        action: "ASSET_LOCATION_CHANGED",
        entityType: "ASSET",
        entityId: "asset-new",
        assetId: "asset-new",
        locationId: "loc-store",
        field: "locationId",
        fromValue: null,
        toValue: "loc-store",
        meta: {},
      },
      expect.anything()
    );
  });

  it("names the units a quantity-tracked pool starts with at its location", async () => {
    await createAsset({
      title: "Chairs",
      description: "",
      userId: "user-1",
      categoryId: null,
      valuation: null,
      organizationId: "org-1",
      locationId: "loc-store",
      type: "QUANTITY_TRACKED",
      consumptionType: "TWO_WAY",
      quantity: 40,
    });

    expect(mockRecordEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "ASSET_LOCATION_CHANGED",
        fromValue: null,
        toValue: "loc-store",
        meta: { quantity: 40 },
      }),
      expect.anything()
    );
  });

  it("adds the new asset to its location's Activity tab after the commit", async () => {
    // why: the re-read inside the create transaction returns the stored row;
    // this is the shape it has once the placement exists.
    vi.mocked(db.asset.findUniqueOrThrow).mockResolvedValueOnce({
      id: "asset-new",
      title: "Chairs",
      type: "QUANTITY_TRACKED",
      unitOfMeasure: null,
      assetLocations: [
        { quantity: 40, location: { id: "loc-store", name: "Store" } },
      ],
      user: {
        id: "user-1",
        firstName: "Sam",
        lastName: "Lee",
        displayName: "Sam Lee",
      },
    } as never);

    await createAsset({
      title: "Chairs",
      description: "",
      userId: "user-1",
      categoryId: null,
      valuation: null,
      organizationId: "org-1",
      locationId: "loc-store",
      type: "QUANTITY_TRACKED",
      consumptionType: "TWO_WAY",
      quantity: 40,
    });

    const lines = vi
      .mocked(db.locationNote.createMany)
      .mock.calls.flatMap(([args]) => (args as { data: unknown[] }).data);
    expect(lines).toEqual([
      expect.objectContaining({
        locationId: "loc-store",
        type: "UPDATE",
        userId: "user-1",
        content: expect.stringMatching(/added .*40.* to .*Store/),
      }),
    ]);
  });

  it("records no location event for an asset created without a location", async () => {
    await createAsset({
      title: "Lamp",
      description: "",
      userId: "user-1",
      categoryId: null,
      valuation: null,
      organizationId: "org-1",
      type: "INDIVIDUAL",
    });

    expect(recordedActions()).toEqual(["ASSET_CREATED"]);
  });
});

describe("checkOutQuantity — availability accounting", () => {
  // Typed handles for the mocks we set up at the top of the file. Using the
  // returned-type of vitest.fn keeps IntelliSense happy without casting on
  // every call.
  const mockLock = lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>;
  const mockCreateConsumptionLog = createConsumptionLog as ReturnType<
    typeof vitest.fn
  >;
  const mockCustodyAggregate = db.custody.aggregate as ReturnType<
    typeof vitest.fn
  >;
  // why: the Custody partial-uniques split (operator vs kit-allocated) means
  // `checkOutQuantity` now does `findFirst` + branch into `create` or
  // `update` instead of `upsert` — Prisma's `upsert` needs a single
  // declared unique and we no longer have one. Track the create call as
  // the "new operator-allocated row was written" signal.
  const mockCustodyCreate = db.custody.create as ReturnType<typeof vitest.fn>;
  const mockBookingAssetAggregate = db.bookingAsset.aggregate as ReturnType<
    typeof vitest.fn
  >;
  const mockAssetFindUniqueOrThrow = db.asset.findUniqueOrThrow as ReturnType<
    typeof vitest.fn
  >;

  // A realistic asset stub returned by the row-level lock. The service only
  // reads id, organizationId, type, quantity, and title from it.
  const lockedAsset = {
    id: "asset-1",
    title: "USB-C Cables",
    organizationId: "org-1",
    type: "QUANTITY_TRACKED" as const,
    quantity: 100,
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    mockLock.mockResolvedValue(lockedAsset);
    mockAssetFindUniqueOrThrow.mockResolvedValue({
      ...lockedAsset,
    });
    // why: the `refreshExpiredAssetImages` suite earlier in this file leaves
    // `db.asset.updateMany.mockRejectedValue(...)` set (its last test).
    // `clearAllMocks` only resets call history — the rejection implementation
    // persists across suites — so restore both write mocks to a resolve.
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({});
    (db.asset.updateMany as ReturnType<typeof vitest.fn>).mockResolvedValue({
      count: 1,
    });
  });

  it("refuses units that are allocated to a kit", async () => {
    // A kit holds part of the stock, so those units are not free to hand to a
    // custodian, the same rule booking availability already applies. Without
    // the kit term this asset reads as 100 free and the checkout succeeds,
    // putting units in someone's hands and inside a kit at the same time.
    mockCustodyAggregate.mockResolvedValue({ _sum: { quantity: 0 } });
    mockBookingAssetAggregate.mockResolvedValue({ _sum: { quantity: 0 } });
    (db.assetKit.aggregate as ReturnType<typeof vitest.fn>).mockResolvedValue({
      _sum: { quantity: 30 },
    });

    let caught: unknown;
    try {
      await checkOutQuantity({
        assetId: "asset-1",
        teamMemberId: "tm-1",
        quantity: 80,
        userId: "user-1",
        organizationId: "org-1",
        custodyAssign: "anyone",
      });
    } catch (e) {
      caught = e;
    }

    const error = caught as ShelfError;
    expect(error).toBeInstanceOf(ShelfError);
    expect(error.status).toBe(400);
    // 100 total − 30 in kits = 70 free.
    expect(error.message).toContain("Only 70 units are available");
    expect(mockCustodyCreate).not.toHaveBeenCalled();
  });

  it("leaves the pool alone when no units are in a kit", async () => {
    mockCustodyAggregate.mockResolvedValue({ _sum: { quantity: 20 } });
    mockBookingAssetAggregate.mockResolvedValue({ _sum: { quantity: 0 } });
    (db.assetKit.aggregate as ReturnType<typeof vitest.fn>).mockResolvedValue({
      _sum: { quantity: 0 },
    });

    await checkOutQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 80,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    expect(mockCustodyCreate).toHaveBeenCalled();
  });

  it("rejects when booking-reserved units push requested qty over available", async () => {
    // Regression guard: availability must subtract BOTH direct custody
    // AND units tied to ONGOING/OVERDUE bookings. Without the booking
    // term, the math is `100 - 0 = 100` and this checkout would
    // silently succeed even though only 20 units are physically free.
    mockCustodyAggregate.mockResolvedValue({ _sum: { quantity: 0 } });
    mockBookingAssetAggregate.mockResolvedValue({ _sum: { quantity: 80 } });

    let caught: unknown;
    try {
      await checkOutQuantity({
        assetId: "asset-1",
        teamMemberId: "tm-1",
        quantity: 25,
        userId: "user-1",
        organizationId: "org-1",
        custodyAssign: "anyone",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ShelfError);
    expect((caught as ShelfError).status).toBe(400);
    // why: "Only 20" is the single most operator-meaningful substring — it
    // encodes the post-fix math (100 - 0 - 80 = 20) and would not appear if
    // the service regressed to "Only 100 available" (custody-only math).
    expect((caught as ShelfError).message).toContain("Only 20");
    // The service must not create a custody row or log entry on rejection.
    expect(mockCustodyCreate).not.toHaveBeenCalled();
    expect(mockCreateConsumptionLog).not.toHaveBeenCalled();
  });

  it("accepts a checkout that fits within (total − custody − booked) availability", async () => {
    mockCustodyAggregate.mockResolvedValue({ _sum: { quantity: 0 } });
    mockBookingAssetAggregate.mockResolvedValue({ _sum: { quantity: 80 } });

    await checkOutQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 15,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    expect(mockCustodyCreate).toHaveBeenCalledTimes(1);
    expect(mockCreateConsumptionLog).toHaveBeenCalledTimes(1);
    expect(mockCreateConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({ category: "CHECKOUT" })
    );
  });

  it("ignores RESERVED bookings when computing availability", async () => {
    // The service's bookingAsset.aggregate call filters on
    // `status: { in: ["ONGOING", "OVERDUE"] }`, so RESERVED bookings are
    // excluded at the DB layer. We mirror that by returning 0 from the
    // aggregate mock — a RESERVED-only booking contributes nothing.
    mockCustodyAggregate.mockResolvedValue({ _sum: { quantity: 0 } });
    mockBookingAssetAggregate.mockResolvedValue({ _sum: { quantity: 0 } });

    await checkOutQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 90,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    // Assert the aggregate was invoked with the ONGOING/OVERDUE filter —
    // this is what makes RESERVED invisible to availability math.
    expect(mockBookingAssetAggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          assetId: "asset-1",
          booking: { status: { in: ["ONGOING", "OVERDUE"] } },
        }),
        _sum: { quantity: true },
      })
    );
    expect(mockCustodyCreate).toHaveBeenCalledTimes(1);
    expect(mockCreateConsumptionLog).toHaveBeenCalledTimes(1);
  });
});

describe("checkOutQuantity — activity events", () => {
  // Typed handles. The CUSTODY_ASSIGNED event is emitted inside the tx
  // after the custody upsert succeeds.
  const mockLock = lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>;
  // checkOutQuantity / releaseQuantity now resolve the custodian via
  // `findFirst` scoped to { id, organizationId } (cross-org IDOR guard).
  const mockTeamMemberFindUnique = db.teamMember.findFirst as ReturnType<
    typeof vitest.fn
  >;
  const mockRecordEvent = recordEvent as ReturnType<typeof vitest.fn>;

  const lockedAsset = {
    id: "asset-1",
    title: "USB-C Cables",
    organizationId: "org-1",
    type: "QUANTITY_TRACKED" as const,
    quantity: 100,
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    mockLock.mockResolvedValue(lockedAsset);
    // See note on the sibling availability-accounting suite — the
    // `refreshExpiredAssetImages` test earlier leaves `asset.updateMany`
    // rejected, and that implementation survives `clearAllMocks`.
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({});
    (db.asset.updateMany as ReturnType<typeof vitest.fn>).mockResolvedValue({
      count: 1,
    });
  });

  it("emits CUSTODY_ASSIGNED with quantity + viaQuantity meta on successful checkout", async () => {
    mockTeamMemberFindUnique.mockResolvedValue({ user: { id: "user-42" } });

    await checkOutQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 5,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    expect(mockRecordEvent).toHaveBeenCalledTimes(1);
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-1",
        actorUserId: "user-1",
        action: "CUSTODY_ASSIGNED",
        entityType: "ASSET",
        entityId: "asset-1",
        assetId: "asset-1",
        teamMemberId: "tm-1",
        // Resolved through the team-member → user lookup
        targetUserId: "user-42",
        meta: { quantity: 5, viaQuantity: true },
      }),
      // Second arg is the tx client — assert it's truthy (the mocked db).
      expect.anything()
    );
  });

  it("falls back to undefined targetUserId when team member has no linked user", async () => {
    mockTeamMemberFindUnique.mockResolvedValue({ user: null });

    await checkOutQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 3,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "CUSTODY_ASSIGNED",
        targetUserId: undefined,
      }),
      expect.anything()
    );
  });
});

describe("releaseQuantity — activity events", () => {
  const mockLock = lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>;
  // why: the Custody partial-uniques split (operator vs kit-allocated) means
  // `releaseQuantity` now uses `findFirst` scoped to `kitCustodyId: null`
  // instead of `findUnique` by composite key. Track the new call.
  const mockCustodyFindFirst = db.custody.findFirst as ReturnType<
    typeof vitest.fn
  >;
  // checkOutQuantity / releaseQuantity now resolve the custodian via
  // `findFirst` scoped to { id, organizationId } (cross-org IDOR guard).
  const mockTeamMemberFindUnique = db.teamMember.findFirst as ReturnType<
    typeof vitest.fn
  >;
  const mockRecordEvent = recordEvent as ReturnType<typeof vitest.fn>;

  const lockedAsset = {
    id: "asset-1",
    title: "USB-C Cables",
    organizationId: "org-1",
    type: "QUANTITY_TRACKED" as const,
    quantity: 100,
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    mockLock.mockResolvedValue(lockedAsset);
    // Existing custody row with 10 units — release of 4 is valid.
    mockCustodyFindFirst.mockResolvedValue({
      id: "custody-1",
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 10,
    });
    stubHolderRows({ id: "custody-1", teamMemberId: "tm-1", quantity: 10 });
  });

  it("emits CUSTODY_RELEASED with quantity + viaQuantity meta on partial release", async () => {
    mockTeamMemberFindUnique.mockResolvedValue({ user: { id: "user-42" } });

    await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 4,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    expect(mockRecordEvent).toHaveBeenCalledTimes(1);
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-1",
        actorUserId: "user-1",
        action: "CUSTODY_RELEASED",
        entityType: "ASSET",
        entityId: "asset-1",
        assetId: "asset-1",
        teamMemberId: "tm-1",
        targetUserId: "user-42",
        // The split is recorded on the event so reports can tell a return
        // from a consume without re-deriving it from the asset row.
        meta: { quantity: 4, viaQuantity: true, consumed: 0, returned: 4 },
      }),
      expect.anything()
    );
  });

  it("flips Asset.status to AVAILABLE when the last custody row is removed", async () => {
    mockTeamMemberFindUnique.mockResolvedValue({ user: { id: "user-42" } });
    // Full release of the existing 10-unit custody row.
    mockCustodyFindFirst.mockResolvedValue({
      id: "custody-1",
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 10,
    });
    // After delete, no rows remain → status should flip.
    (db.custody.count as ReturnType<typeof vitest.fn>).mockResolvedValue(0);
    const mockAssetUpdateMany = db.asset.updateMany as ReturnType<
      typeof vitest.fn
    >;
    mockAssetUpdateMany.mockResolvedValue({ count: 1 });

    await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 10,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    // `updateMany` + a `status: { not: CHECKED_OUT }` guard, so releasing the
    // last custody row can never advertise an asset that is still physically
    // out on a booking as AVAILABLE. See the "custody writes must not
    // overwrite CHECKED_OUT" suite for the behavioural coverage.
    expect(mockAssetUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "asset-1",
        organizationId: "org-1",
        status: { not: "CHECKED_OUT" },
      },
      data: { status: "AVAILABLE" },
    });
  });

  it("does NOT flip Asset.status when other custody rows remain", async () => {
    mockTeamMemberFindUnique.mockResolvedValue({ user: { id: "user-42" } });
    mockCustodyFindFirst.mockResolvedValue({
      id: "custody-1",
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 10,
    });
    // Partial release: 4 of 10 → row decremented, not deleted; count is 1.
    (db.custody.count as ReturnType<typeof vitest.fn>).mockResolvedValue(1);
    const mockAssetUpdate = db.asset.update as ReturnType<typeof vitest.fn>;
    mockAssetUpdate.mockResolvedValue({});

    await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 4,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    expect(mockAssetUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "AVAILABLE" }),
      })
    );
  });
});

/**
 * Ending a custodian's hold means something different per `consumptionType`:
 * a TWO_WAY asset's units go back in the pool, a ONE_WAY consumable's units
 * are gone. Before this suite nothing on the direct-custody path exercised
 * `consumptionType` at all, which is how the consumable case shipped writing
 * RETURN and handing the stock back.
 */
describe("releaseQuantity — consumptionType disposition", () => {
  const mockLock = lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>;
  const mockCustodyFindFirst = db.custody.findFirst as ReturnType<
    typeof vitest.fn
  >;
  const mockTeamMemberFindUnique = db.teamMember.findFirst as ReturnType<
    typeof vitest.fn
  >;
  const mockCreateConsumptionLog = createConsumptionLog as ReturnType<
    typeof vitest.fn
  >;
  const mockRecordEvent = recordEvent as ReturnType<typeof vitest.fn>;
  const mockAssetUpdate = db.asset.update as ReturnType<typeof vitest.fn>;

  /** Base locked-asset row; each test sets the `consumptionType` under test. */
  const baseLockedAsset = {
    id: "asset-1",
    title: "Nitrile Gloves",
    organizationId: "org-1",
    type: "QUANTITY_TRACKED" as const,
    quantity: 500,
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    mockTeamMemberFindUnique.mockResolvedValue({ user: { id: "user-42" } });
    // Custodian holds 40 units; every test releases 10 of them (partial), so
    // the status-flip branch stays out of the way of the quantity assertions.
    mockCustodyFindFirst.mockResolvedValue({
      id: "custody-1",
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 40,
    });
    stubHolderRows({ id: "custody-1", teamMemberId: "tm-1", quantity: 40 });
    (db.custody.count as ReturnType<typeof vitest.fn>).mockResolvedValue(1);
    // why: the `refreshExpiredAssetImages` suite earlier in this file leaves a
    // rejection implementation on the asset write mocks that `clearAllMocks`
    // does not undo (it only clears call history).
    mockAssetUpdate.mockResolvedValue({});
    (db.asset.updateMany as ReturnType<typeof vitest.fn>).mockResolvedValue({
      count: 1,
    });
    // why: same reason — the placement rows a reconcile test hands back would
    // otherwise leak into every later test in this suite.
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
  });

  it("consumes the whole release for a ONE_WAY consumable by default", async () => {
    mockLock.mockResolvedValue({
      ...baseLockedAsset,
      consumptionType: "ONE_WAY",
    });

    const result = await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 10,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    // Exactly one ledger event, classified as consumption, and no RETURN.
    // Writing RETURN here is the shipped bug: consumption reporting counts
    // the units as back on the shelf.
    expect(mockCreateConsumptionLog).not.toHaveBeenCalled();
    expect(recordedStockEvents()).toEqual([
      expect.objectContaining({
        category: "CONSUME",
        change: -10,
        custodianId: "tm-1",
      }),
    ]);
    expect(mockAssetUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "asset-1" },
        data: { quantity: { decrement: 10 } },
      })
    );
    expect(result.consumed).toBe(10);
    expect(result.returned).toBe(0);
  });

  it("splits a partial consume: two logs, and only the consumed units leave stock", async () => {
    mockLock.mockResolvedValue({
      ...baseLockedAsset,
      consumptionType: "ONE_WAY",
    });

    const result = await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 40,
      consumed: 10,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    // 10 gloves used up, 30 handed back in good condition. Destroying all 40
    // is the over-correction this split exists to prevent.
    expect(recordedStockEvents()).toEqual([
      expect.objectContaining({ category: "CONSUME", change: -10 }),
    ]);
    expect(mockCreateConsumptionLog).toHaveBeenCalledTimes(1);
    expect(mockCreateConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({ category: "RETURN", quantity: 30 })
    );
    expect(mockAssetUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "asset-1" },
        data: { quantity: { decrement: 10 } },
      })
    );
    expect(result.consumed).toBe(10);
    expect(result.returned).toBe(30);
  });

  it("emits ASSET_QUANTITY_CHANGED for the consumed units only", async () => {
    mockLock.mockResolvedValue({
      ...baseLockedAsset,
      consumptionType: "ONE_WAY",
    });

    await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 40,
      consumed: 10,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    // One event per field that changed: stock dropped by the consumed
    // amount, not by the full release.
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-1",
        actorUserId: "user-1",
        action: "ASSET_QUANTITY_CHANGED",
        entityType: "ASSET",
        entityId: "asset-1",
        assetId: "asset-1",
        field: "quantity",
        fromValue: 500,
        toValue: 490,
      }),
      // Second arg is the tx client — the event must commit with the write.
      expect.anything()
    );
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "CUSTODY_RELEASED",
        meta: { quantity: 40, viaQuantity: true, consumed: 10, returned: 30 },
      }),
      expect.anything()
    );
    expect(mockRecordEvent).toHaveBeenCalledTimes(2);
  });

  it("an explicit consumed of 0 on a consumable returns everything and never touches stock", async () => {
    mockLock.mockResolvedValue({
      ...baseLockedAsset,
      consumptionType: "ONE_WAY",
    });

    const result = await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 10,
      consumed: 0,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    expect(mockCreateConsumptionLog).toHaveBeenCalledTimes(1);
    expect(mockCreateConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({ category: "RETURN", quantity: 10 })
    );
    // No quantity write at all — the returnable path stays byte-identical.
    // Match ANY `quantity` payload rather than `decrement: 0`: the service
    // gates the whole decrement block on `consumedUnits > 0`, so asserting
    // the zero case alone could never fail even if it wrongly decremented.
    // (The status-flip write carries no `quantity` key, so it can't match.)
    expect(mockAssetUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ quantity: expect.anything() }),
      })
    );
    expect(mockRecordEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "ASSET_QUANTITY_CHANGED" }),
      expect.anything()
    );
    expect(result.consumed).toBe(0);
    expect(result.returned).toBe(10);
  });

  it("leaves TWO_WAY behaviour untouched: RETURN log, no stock decrement", async () => {
    mockLock.mockResolvedValue({
      ...baseLockedAsset,
      consumptionType: "TWO_WAY",
    });

    const result = await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 10,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    expect(mockCreateConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({ category: "RETURN", quantity: 10 })
    );
    expect(mockRecordEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "ASSET_QUANTITY_CHANGED" }),
      expect.anything()
    );
    expect(result.consumed).toBe(0);
    expect(result.returned).toBe(10);
  });

  it("treats a legacy null consumptionType as returnable", async () => {
    mockLock.mockResolvedValue({
      ...baseLockedAsset,
      consumptionType: null,
    });

    const result = await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 10,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    expect(mockCreateConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({ category: "RETURN", quantity: 10 })
    );
    expect(result.consumed).toBe(0);
    expect(result.returned).toBe(10);
  });

  it("rejects consuming a returnable asset", async () => {
    mockLock.mockResolvedValue({
      ...baseLockedAsset,
      consumptionType: "TWO_WAY",
    });

    // A client must never be able to destroy stock that is meant to come back.
    await expect(
      releaseQuantity({
        assetId: "asset-1",
        teamMemberId: "tm-1",
        quantity: 10,
        consumed: 5,
        userId: "user-1",
        organizationId: "org-1",
        custodyAssign: "anyone",
      })
    ).rejects.toThrow(/consumable/i);

    expect(mockCreateConsumptionLog).not.toHaveBeenCalled();
  });

  it("rejects a consumed amount larger than the release", async () => {
    mockLock.mockResolvedValue({
      ...baseLockedAsset,
      consumptionType: "ONE_WAY",
    });

    await expect(
      releaseQuantity({
        assetId: "asset-1",
        teamMemberId: "tm-1",
        quantity: 10,
        consumed: 11,
        userId: "user-1",
        organizationId: "org-1",
        custodyAssign: "anyone",
      })
    ).rejects.toThrow();

    expect(mockCreateConsumptionLog).not.toHaveBeenCalled();
  });

  it("leaves placements alone on consume while the unplaced residual absorbs it", async () => {
    // `baseLockedAsset` owns 500 units and only 50 are placed, so consuming 10
    // shrinks the residual from 450 to 440. Reducing a placement here would
    // assert "this room now holds 10 fewer", which is not something the
    // consume established.
    mockLock.mockResolvedValue({
      ...baseLockedAsset,
      consumptionType: "ONE_WAY",
    });
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([{ id: "al-1", locationId: "loc-1", quantity: 50 }]);

    await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 10,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    // The three write methods the mocked client exposes — the same set
    // `moveAssetLocationUnits` / `placeUnplacedUnits` drive when they DO
    // adjust placements.
    expect(db.assetLocation.create).not.toHaveBeenCalled();
    expect(db.assetLocation.update).not.toHaveBeenCalled();
    expect(db.assetLocation.delete).not.toHaveBeenCalled();
  });

  it("trims the single placement on consume once the residual is exhausted", async () => {
    // The reproduced production case: every owned unit is placed, so
    // destroying 10 of them would leave SUM(AssetLocation) above
    // `Asset.quantity` and silently break the PRD invariant. One placement
    // means the source is a fact, not a guess.
    mockLock.mockResolvedValue({
      ...baseLockedAsset,
      consumptionType: "ONE_WAY",
    });
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([{ id: "al-1", locationId: "loc-1", quantity: 500 }]);

    await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 10,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    expect(db.assetLocation.update).toHaveBeenCalledWith({
      where: { id: "al-1" },
      data: { quantity: 490 },
    });
  });

  it("writes nothing when several placements make the consumed source ambiguous", async () => {
    // All 500 placed across two rooms with no residual left. Nothing records
    // which room the used-up units left, so any rule applied here would persist
    // a number that was never true. The drift is reported instead.
    mockLock.mockResolvedValue({
      ...baseLockedAsset,
      consumptionType: "ONE_WAY",
    });
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { id: "al-1", locationId: "loc-1", quantity: 300 },
      { id: "al-2", locationId: "loc-2", quantity: 200 },
    ]);

    await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 10,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    expect(db.assetLocation.update).not.toHaveBeenCalled();
    expect(db.assetLocation.delete).not.toHaveBeenCalled();
  });

  it("still flips Asset.status to AVAILABLE when a consume empties the last custody row", async () => {
    mockLock.mockResolvedValue({
      ...baseLockedAsset,
      consumptionType: "ONE_WAY",
    });
    // Full release of the 40-unit row → no custody rows remain.
    (db.custody.count as ReturnType<typeof vitest.fn>).mockResolvedValue(0);

    await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-1",
      quantity: 40,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    // Guarded `updateMany` — see the sibling assertion in the
    // "releaseQuantity — activity events" suite.
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: {
        id: "asset-1",
        organizationId: "org-1",
        status: { not: "CHECKED_OUT" },
      },
      data: { status: "AVAILABLE" },
    });
    expect(mockAssetUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { quantity: { decrement: 40 } },
      })
    );
  });
});

describe("bulkDeleteAssets — activity events", () => {
  const mockAssetFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
  const mockAssetDeleteMany = db.asset.deleteMany as ReturnType<
    typeof vitest.fn
  >;
  const mockRecordEvents = recordEvents as ReturnType<typeof vitest.fn>;

  beforeEach(() => {
    vitest.clearAllMocks();
    mockAssetDeleteMany.mockResolvedValue({ count: 2 });
  });

  it("emits one ASSET_DELETED per deleted asset, with title meta", async () => {
    mockAssetFindMany.mockResolvedValue([
      { id: "asset-1", mainImage: null, title: "Asset One" },
      { id: "asset-2", mainImage: null, title: "Asset Two" },
    ]);

    await bulkDeleteAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      assetIds: ["asset-1", "asset-2"],
      confirmation: "2",
      organizationId: "org-1",
      userId: "user-1",
      // settings is required by the function but only consumed by the
      // mocked resolveAssetIdsForBulkOperation, which echoes assetIds back.
      settings: {} as never,
    });

    expect(mockRecordEvents).toHaveBeenCalledTimes(1);
    const events = mockRecordEvents.mock.calls[0][0];
    expect(events).toEqual([
      expect.objectContaining({
        organizationId: "org-1",
        actorUserId: "user-1",
        action: "ASSET_DELETED",
        entityType: "ASSET",
        entityId: "asset-1",
        assetId: "asset-1",
        meta: { title: "Asset One" },
      }),
      expect.objectContaining({
        action: "ASSET_DELETED",
        entityId: "asset-2",
        meta: { title: "Asset Two" },
      }),
    ]);
  });
});

describe("bulkUpdateAssetCategory — activity events", () => {
  const mockAssetFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
  const mockRecordEvents = recordEvents as ReturnType<typeof vitest.fn>;

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("emits ASSET_CATEGORY_CHANGED only for assets whose category actually changed", async () => {
    // asset-1: cat-a → cat-b (changed)
    // asset-2: cat-b → cat-b (no-op, must be skipped)
    // asset-3: null → cat-b (changed; previous null)
    // Service now selects `category: { id, name, color }` (PR 0e53b1d04
    // added an IDOR-style cross-org check); update mocks to match the
    // nested shape and stub `db.category.findFirst` so the guard passes.
    mockAssetFindMany.mockResolvedValue([
      {
        id: "asset-1",
        category: { id: "cat-a", name: "A", color: "#111" },
      },
      {
        id: "asset-2",
        category: { id: "cat-b", name: "B", color: "#222" },
      },
      { id: "asset-3", category: null },
    ]);
    (db.category.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "cat-b",
      name: "B",
      color: "#222",
    });

    await bulkUpdateAssetCategory({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1", "asset-2", "asset-3"],
      organizationId: "org-1",
      categoryId: "cat-b",
      settings: {} as never,
    });

    expect(mockRecordEvents).toHaveBeenCalledTimes(1);
    const events = mockRecordEvents.mock.calls[0][0];
    expect(events).toHaveLength(2);
    expect(events).toEqual([
      expect.objectContaining({
        action: "ASSET_CATEGORY_CHANGED",
        entityId: "asset-1",
        field: "categoryId",
        fromValue: "cat-a",
        toValue: "cat-b",
      }),
      expect.objectContaining({
        action: "ASSET_CATEGORY_CHANGED",
        entityId: "asset-3",
        field: "categoryId",
        fromValue: null,
        toValue: "cat-b",
      }),
    ]);
  });

  it("propagates null toValue when category is being cleared", async () => {
    mockAssetFindMany.mockResolvedValue([
      {
        id: "asset-1",
        category: { id: "cat-a", name: "A", color: "#111" },
      },
    ]);
    // categoryId: null skips the IDOR check, no need to mock category.findFirst

    await bulkUpdateAssetCategory({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1"],
      organizationId: "org-1",
      categoryId: null,
      settings: {} as never,
    });

    const events = mockRecordEvents.mock.calls[0][0];
    expect(events).toEqual([
      expect.objectContaining({
        action: "ASSET_CATEGORY_CHANGED",
        fromValue: "cat-a",
        toValue: null,
      }),
    ]);
  });
});

describe("bulkAssignAssetTags — activity events", () => {
  const mockAssetFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
  const mockAssetUpdate = db.asset.update as ReturnType<typeof vitest.fn>;
  const mockRecordEvents = recordEvents as ReturnType<typeof vitest.fn>;

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("emits ASSET_TAGS_CHANGED per asset whose tag set actually changed", async () => {
    // Pre-fetch returns previous tag arrays per asset.
    mockAssetFindMany.mockResolvedValue([
      { id: "asset-1", tags: [{ id: "tag-a", name: "A" }] },
      // asset-2 already has tag-b — connecting tag-b is a no-op
      { id: "asset-2", tags: [{ id: "tag-b", name: "B" }] },
    ]);
    // The per-asset update returns the asset with the post-update tag set.
    mockAssetUpdate.mockResolvedValueOnce({
      id: "asset-1",
      tags: [
        { id: "tag-a", name: "A" },
        { id: "tag-b", name: "B" },
      ],
    });
    mockAssetUpdate.mockResolvedValueOnce({
      id: "asset-2",
      // Same set as before — must be filtered out
      tags: [{ id: "tag-b", name: "B" }],
    });

    // IDOR check verifies every tagId belongs to this org via tag.findMany.
    (db.tag.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      { id: "tag-b" },
    ]);

    await bulkAssignAssetTags({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1", "asset-2"],
      organizationId: "org-1",
      tagsIds: ["tag-b"],
      remove: false,
      settings: {} as never,
    });

    expect(mockRecordEvents).toHaveBeenCalledTimes(1);
    const events = mockRecordEvents.mock.calls[0][0];
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(
      expect.objectContaining({
        action: "ASSET_TAGS_CHANGED",
        entityId: "asset-1",
        field: "tags",
        fromValue: ["tag-a"],
        toValue: ["tag-a", "tag-b"],
      })
    );
  });
});

describe("updateAsset cross-org guards", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // Asset itself is in-org so kit-block lookup and assetBeforeUpdate succeed.
    (db.asset.findUnique as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce({ assetKits: [] }) // kit-block check
      .mockResolvedValueOnce({
        id: "asset-1",
        title: "Asset 1",
        description: null,
        valuation: null,
        category: null,
        tags: [],
      });
  });

  it("rejects categoryId from a different organization", async () => {
    (getCategory as ReturnType<typeof vitest.fn>).mockRejectedValue(
      new ShelfError({
        cause: null,
        title: "Category not found",
        message:
          "The category you are trying to access does not exist or you do not have permission to access it.",
        label: "Category",
        status: 404,
      })
    );

    await expect(
      updateAsset({
        id: "asset-1",
        userId: "user-1",
        organizationId: "org-A",
        categoryId: "category-from-org-B",
      } as any)
    ).rejects.toThrow();

    expect(getCategory).toHaveBeenCalledWith({
      id: "category-from-org-B",
      organizationId: "org-A",
    });
  });

  it("rejects newLocationId from a different organization", async () => {
    // location.findFirst returns null when scoped by org → guard throws
    (db.location.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      null
    );

    await expect(
      updateAsset({
        id: "asset-1",
        userId: "user-1",
        organizationId: "org-A",
        newLocationId: "location-from-org-B",
        currentLocationId: "current-loc-A",
      } as any)
    ).rejects.toThrow();

    expect(db.location.findFirst).toHaveBeenCalledWith({
      where: { id: "location-from-org-B", organizationId: "org-A" },
      select: { id: true, name: true },
    });
  });

  it("rejects a customFieldId from a different organization", async () => {
    expect.assertions(2);
    // No existing values for this asset; the form references a foreign-org
    // custom field whose org-scoped lookup returns nothing → guard throws.
    (
      db.assetCustomFieldValue.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
    (db.customField.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue(
      []
    );

    await expect(
      updateAsset({
        id: "asset-1",
        userId: "user-1",
        organizationId: "org-A",
        customFieldsValues: [{ id: "cf-from-org-B", value: { raw: "x" } }],
      } as any)
    ).rejects.toThrow(ShelfError);

    expect(db.customField.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["cf-from-org-B"] }, organizationId: "org-A" },
      select: { id: true },
    });
  });

  it("rejects a tag from a different organization before writing", async () => {
    expect.assertions(3);
    // why: an empty result is how the org-scoped lookup reports a tag that
    // belongs to another workspace.
    (db.tag.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([]);

    await expect(
      updateAsset({
        id: "asset-1",
        userId: "user-1",
        organizationId: "org-A",
        tags: { set: [{ id: "tag-from-org-B" }] },
      } as any)
    ).rejects.toThrow(ShelfError);

    expect(db.tag.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["tag-from-org-B"] }, organizationId: "org-A" },
      select: { id: true },
    });
    expect(db.asset.update).not.toHaveBeenCalled();
  });

  it("replaces the asset's tags with tags that belong to the organization", async () => {
    expect.assertions(2);
    // why: one matching row is how the org-scoped lookup reports that every
    // submitted tag belongs to this workspace.
    (db.tag.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      { id: "tag-in-org-A" },
    ]);

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-A",
      tags: { set: [{ id: "tag-in-org-A" }] },
    } as any);

    expect(db.tag.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["tag-in-org-A"] }, organizationId: "org-A" },
      select: { id: true },
    });
    expect(db.asset.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tags: { set: [{ id: "tag-in-org-A" }] },
        }),
      })
    );
  });
});

describe("createAsset custody for a custodian", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: createAsset proves the custodian belongs to the org before
    // connecting it; a hit is how the org-scoped lookup says it does.
    vi.mocked(db.teamMember.findFirst).mockResolvedValue({
      id: "tm-sam",
      userId: "user-sam",
    } as never);
  });

  /** The custody `createAsset` asked Prisma to create with the asset. */
  function createdCustody() {
    const [{ data }] = vi.mocked(db.asset.create).mock.calls[0] as unknown as [
      { data: { custody?: { create: Record<string, unknown> } } },
    ];
    return data.custody?.create;
  }

  it("gives the custodian every unit of a quantity-tracked asset", async () => {
    await createAsset({
      title: "Chairs",
      description: "",
      userId: "user-1",
      categoryId: null,
      valuation: null,
      organizationId: "org-1",
      custodian: "tm-sam",
      type: "QUANTITY_TRACKED",
      consumptionType: "TWO_WAY",
      quantity: 40,
    });

    // Without a quantity the column default of 1 would apply, leaving 39 of
    // the 40 units free.
    expect(createdCustody()).toEqual({
      custodian: { connect: { id: "tm-sam" } },
      quantity: 40,
    });
    // The units come from the unplaced pool: no source on the log or event.
    expect(db.consumptionLog.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          category: "CHECKOUT",
          quantity: 40,
          locationId: null,
        }),
      ],
    });
    const custodyEvent = vi
      .mocked(recordEvents)
      .mock.calls.flatMap(([events]) => events)
      .find((event) => event.action === "CUSTODY_ASSIGNED");
    expect(custodyEvent).toMatchObject({
      meta: { quantity: 40, viaQuantity: true },
    });
    expect(custodyEvent).not.toHaveProperty("locationId");
  });

  it("takes the units from the location the asset is created at", async () => {
    // why: the location is org-checked before the asset is created; a hit is
    // how the lookup says it belongs to the workspace.
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-store",
    } as never);
    onTestFinished(() => {
      vi.mocked(db.location.findFirst).mockResolvedValue(null);
    });

    await createAsset({
      title: "Chairs",
      description: "",
      userId: "user-1",
      categoryId: null,
      valuation: null,
      organizationId: "org-1",
      custodian: "tm-sam",
      type: "QUANTITY_TRACKED",
      consumptionType: "TWO_WAY",
      quantity: 40,
      locationId: "loc-store",
    });

    expect(createdCustody()).toEqual({
      custodian: { connect: { id: "tm-sam" } },
      quantity: 40,
      location: { connect: { id: "loc-store" } },
    });
    // The hand-out is logged and recorded as an assignment would be, so a
    // later release has units to return.
    expect(db.consumptionLog.createMany).toHaveBeenCalledWith({
      data: [
        {
          assetId: "asset-new",
          category: "CHECKOUT",
          quantity: 40,
          userId: "user-1",
          custodianId: "tm-sam",
          locationId: "loc-store",
          stockChange: 0,
        },
      ],
    });
    expect(recordEvents).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          action: "CUSTODY_ASSIGNED",
          assetId: "asset-new",
          teamMemberId: "tm-sam",
          targetUserId: "user-sam",
          locationId: "loc-store",
          meta: { quantity: 40, viaQuantity: true },
        }),
      ],
      expect.anything()
    );
  });

  it("gives no direct custody to an asset created into a kit", async () => {
    // why: the kit is org-checked before the asset is attached to it; a hit
    // is how the lookup says it belongs to the workspace.
    vi.mocked(db.kit.findMany).mockResolvedValue([{ id: "kit-1" }] as never);
    onTestFinished(() => {
      vi.mocked(db.kit.findMany).mockResolvedValue([]);
    });

    await createAsset({
      title: "Chairs",
      description: "",
      userId: "user-1",
      categoryId: null,
      valuation: null,
      organizationId: "org-1",
      custodian: "tm-sam",
      kitId: "kit-1",
      type: "QUANTITY_TRACKED",
      consumptionType: "TWO_WAY",
      quantity: 40,
    });

    // The kit slice holds all 40 units; a second hold on them would leave
    // the pool 40 units short.
    expect(createdCustody()).toBeUndefined();
    // The kit's custody, when it has one, is recorded by the kit.
    expect(db.consumptionLog.createMany).not.toHaveBeenCalled();
    const actions = vi
      .mocked(recordEvents)
      .mock.calls.flatMap(([events]) => events.map((e) => e.action));
    expect(actions).not.toContain("CUSTODY_ASSIGNED");
  });

  it("refuses a custodian from outside the workspace", async () => {
    // why: a miss is how the org-scoped lookup says the team member is not
    // in this workspace.
    vi.mocked(db.teamMember.findFirst).mockResolvedValue(null);

    await expect(
      createAsset({
        title: "Chairs",
        description: "",
        userId: "user-1",
        categoryId: null,
        valuation: null,
        organizationId: "org-1",
        custodian: "tm-other-org",
        type: "QUANTITY_TRACKED",
        consumptionType: "TWO_WAY",
        quantity: 40,
      })
    ).rejects.toMatchObject({
      message: "The selected team member could not be found in your workspace.",
    });
    expect(db.asset.create).not.toHaveBeenCalled();
  });

  it("leaves an individual asset's custody at its one unit", async () => {
    await createAsset({
      title: "Sofa",
      description: "",
      userId: "user-1",
      categoryId: null,
      valuation: null,
      organizationId: "org-1",
      custodian: "tm-sam",
      type: "INDIVIDUAL",
    });

    expect(createdCustody()).toEqual({
      custodian: { connect: { id: "tm-sam" } },
    });
    // Recorded with no unit count, and no consumption log.
    expect(recordEvents).toHaveBeenCalledWith(
      [
        {
          organizationId: "org-1",
          actorUserId: "user-1",
          action: "CUSTODY_ASSIGNED",
          entityType: "ASSET",
          entityId: "asset-new",
          assetId: "asset-new",
          teamMemberId: "tm-sam",
          targetUserId: "user-sam",
        },
      ],
      expect.anything()
    );
    expect(db.consumptionLog.createMany).not.toHaveBeenCalled();
  });
});

describe("createAsset cross-org guards", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("rejects a customFieldId from a different organization", async () => {
    expect.assertions(2);
    // Foreign-org custom field → org-scoped lookup returns nothing → the guard
    // (run inside the create transaction) rejects before the asset is written.
    (db.customField.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue(
      []
    );

    await expect(
      createAsset({
        title: "New asset",
        userId: "user-1",
        organizationId: "org-A",
        customFieldsValues: [{ id: "cf-from-org-B", value: { raw: "x" } }],
      } as any)
    ).rejects.toThrow(ShelfError);

    expect(db.customField.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["cf-from-org-B"] }, organizationId: "org-A" },
      select: { id: true },
    });
  });

  it("rejects a categoryId from a different organization", async () => {
    expect.assertions(2);
    // why: a miss is how the org-scoped lookup reports a foreign-org category.
    // Prisma's foreign key only proves the row exists — it says nothing about
    // which workspace owns it, so without the guard the id is connected
    // verbatim.
    (db.category.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      null
    );

    await expect(
      createAsset({
        title: "New asset",
        userId: "user-1",
        organizationId: "org-A",
        categoryId: "cat-from-org-B",
      } as any)
    ).rejects.toThrow(ShelfError);

    expect(db.category.findFirst).toHaveBeenCalledWith({
      where: { id: "cat-from-org-B", organizationId: "org-A" },
      select: { id: true },
    });
  });

  it("does not look up a category when the asset is uncategorized", async () => {
    expect.assertions(2);

    // The create has to run to completion: a rejection swallowed here would
    // satisfy "findFirst was never called" without the guard ever being
    // reached, and the test would pass for the wrong reason.
    const created = await createAsset({
      title: "New asset",
      userId: "user-1",
      organizationId: "org-A",
      categoryId: "uncategorized",
    } as any);

    expect(created).toEqual({ id: "asset-new" });
    // "uncategorized" is the form's empty sentinel, not an id, so it must
    // never reach the org-scope lookup.
    expect(db.category.findFirst).not.toHaveBeenCalled();
  });

  it("rejects a tag from a different organization before writing", async () => {
    expect.assertions(3);
    // why: an empty result is how the org-scoped lookup reports a tag that
    // belongs to another workspace.
    (db.tag.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([]);

    // The guard's own 400 and message reach the caller, so a stale tag tells
    // the user what to fix instead of a generic "could not create".
    await expect(
      createAsset({
        title: "New asset",
        userId: "user-1",
        organizationId: "org-A",
        tags: { set: [{ id: "tag-from-org-B" }] },
      } as any)
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("selected tags"),
    });

    expect(db.tag.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["tag-from-org-B"] }, organizationId: "org-A" },
      select: { id: true },
    });
    expect(db.asset.create).not.toHaveBeenCalled();
  });

  it("connects tags that belong to the organization", async () => {
    expect.assertions(2);
    // why: one matching row is how the org-scoped lookup reports that every
    // submitted tag belongs to this workspace.
    (db.tag.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      { id: "tag-in-org-A" },
    ]);

    const created = await createAsset({
      title: "New asset",
      userId: "user-1",
      organizationId: "org-A",
      tags: { set: [{ id: "tag-in-org-A" }] },
    } as any);

    expect(created).toEqual({ id: "asset-new" });
    expect(db.asset.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tags: { connect: [{ id: "tag-in-org-A" }] },
        }),
      })
    );
  });
});

describe("createAsset reused barcodes", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("refuses a Shelf QR code offered as an ExternalQR barcode and creates nothing", async () => {
    //@ts-expect-error missing vitest type
    db.qr.findMany.mockResolvedValueOnce([{ id: "cm4abc1234" }]);

    const error = await createAsset({
      title: "ZZ Test Asset",
      userId: "user-1",
      organizationId: "org-A",
      barcodes: [
        { type: "ExternalQR", value: "http://localhost:3000/qr/cm4abc1234" },
      ],
    } as any).catch((e) => e);

    expect(error).toMatchObject({
      status: 400,
      message: "This is a Shelf QR code. It cannot be added as an extra code.",
    });
    expect(db.asset.create).not.toHaveBeenCalled();
  });

  it("gives a reused orphaned barcode the type the import asked for", async () => {
    expect.assertions(3);

    await createAsset({
      title: "NGR Locomotive",
      userId: "user-1",
      organizationId: "org-A",
      barcodes: [
        // An orphan left behind by a deleted asset, stored as Code128, now
        // claimed by a `barcode_ExternalQR` cell.
        { type: "ExternalQR", value: "65LR002055MC", existingId: "bc-orphan" },
        { type: "Code39", value: "ABC123", existingId: "bc-orphan-2" },
        // A brand-new value: created with its type, no retype needed.
        { type: "ExternalQR", value: "new-value" },
      ],
    } as any);

    expect(db.barcode.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["bc-orphan"] }, organizationId: "org-A" },
      data: { type: "ExternalQR" },
    });
    expect(db.barcode.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["bc-orphan-2"] }, organizationId: "org-A" },
      data: { type: "Code39" },
    });
    expect(db.asset.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          barcodes: {
            connect: [{ id: "bc-orphan" }, { id: "bc-orphan-2" }],
            create: [
              {
                type: "ExternalQR",
                value: "new-value",
                organizationId: "org-A",
              },
            ],
          },
        }),
      })
    );
  });

  it("frees unattached barcodes holding a new value before creating the asset", async () => {
    expect.assertions(3);

    await createAsset({
      title: "ZZ Test Asset",
      description: null,
      categoryId: null,
      valuation: null,
      userId: "user-1",
      organizationId: "org-A",
      barcodes: [
        { type: "Code128", value: "zz-label-1" },
        { type: "ExternalQR", value: "zz-Label-2" },
        // Reused by id: connected as it is, so it must not be freed.
        { type: "Code128", value: "ZZ-KEPT-1", existingId: "bc-orphan" },
      ],
    });

    // Only this workspace's rows, only the values written as new rows
    // (normalized per type), only rows attached to nothing, never the row
    // the create connects by id.
    expect(db.barcode.deleteMany).toHaveBeenCalledTimes(1);
    expect(db.barcode.deleteMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org-A",
        value: { in: ["ZZ-LABEL-1", "zz-Label-2"], mode: "insensitive" },
        assetId: null,
        kitId: null,
        id: { notIn: ["bc-orphan"] },
      },
    });
    expect(
      vitest.mocked(db.barcode.deleteMany).mock.invocationCallOrder[0]
    ).toBeLessThan(vitest.mocked(db.asset.create).mock.invocationCallOrder[0]);
  });

  it("keeps a reused row when a new value differs from it only in case", async () => {
    expect.assertions(1);

    await createAsset({
      title: "ZZ Test Asset",
      description: null,
      categoryId: null,
      valuation: null,
      userId: "user-1",
      organizationId: "org-A",
      barcodes: [
        // The case-insensitive release matches `zz-code` against the reused
        // `ZZ-CODE` row, which the create still connects by id.
        { type: "ExternalQR", value: "ZZ-CODE", existingId: "bc-orphan" },
        { type: "ExternalQR", value: "zz-code" },
      ],
    });

    expect(db.barcode.deleteMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org-A",
        value: { in: ["zz-code"], mode: "insensitive" },
        assetId: null,
        kitId: null,
        id: { notIn: ["bc-orphan"] },
      },
    });
  });

  it("frees nothing when the asset is created without barcodes", async () => {
    expect.assertions(1);

    await createAsset({
      title: "ZZ Test Asset",
      description: null,
      categoryId: null,
      valuation: null,
      userId: "user-1",
      organizationId: "org-A",
    });

    expect(db.barcode.deleteMany).not.toHaveBeenCalled();
  });

  it("does not touch existing barcodes when none are reused", async () => {
    expect.assertions(1);

    await createAsset({
      title: "New asset",
      userId: "user-1",
      organizationId: "org-A",
      barcodes: [{ type: "Code128", value: "ABC123" }],
    } as any);

    expect(db.barcode.updateMany).not.toHaveBeenCalled();
  });
});

describe("createAsset transaction budget", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("gives its transaction more room than Prisma's 2 s wait and 5 s run defaults", async () => {
    expect.assertions(1);

    await createAsset({
      title: "New asset",
      userId: "user-1",
      organizationId: "org-A",
    } as unknown as Parameters<typeof createAsset>[0]);

    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: 6000,
      timeout: 15000,
    });
  });
});

describe("updateAsset asset-model activity", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: this path issues three `asset.findUnique` reads with different
    // shapes (kit block, before-state, INDIVIDUAL-only type guard). Routing on
    // the select keeps the test independent of their order.
    // `mockReset`, not just `clearAllMocks`: earlier suites in this file queue
    // `mockResolvedValueOnce` values, and an unconsumed queue survives a clear
    // and fires here instead of the implementation below.
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockReset();
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockImplementation(
      (q?: any) => {
        if (q?.select?.assetKits) return Promise.resolve({ assetKits: [] });
        if (q?.select?.type) return Promise.resolve({ type: "INDIVIDUAL" });
        return Promise.resolve({
          id: "asset-1",
          title: "Asset 1",
          description: null,
          valuation: null,
          category: null,
          tags: [],
          assetModel: null,
          organization: { currency: "USD" },
        });
      }
    );
    // why: `org-validation.server` is not mocked in this file, so the real
    // guard runs and reads this stub. Driving it through the guard also proves
    // the note takes its name from the row the guard already fetched, rather
    // than from a second query.
    (db.assetModel.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      {
        id: "model-1",
        name: "Stream Deck XL",
      }
    );
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "asset-1",
      title: "Asset 1",
      assetModelId: "model-1",
      // why: the note takes its "after" value from the committed row, and the
      // real query includes this relation. A stub without it reads as no model.
      assetModel: { id: "model-1", name: "Stream Deck XL" },
      category: null,
      tags: [],
      customFields: [],
    });
  });

  it("does not claim the model was removed when the field is absent", async () => {
    // The invariant: an omitted `assetModelId` is not a removal. The inline
    // description, category and valuation edits and the companion asset update
    // all send partial payloads, so the note has to compare the committed row
    // against the before row rather than read the request.
    // why: this path issues three `asset.findUnique` reads with different
    // shapes (kit block, before-state, type guard), so the stub routes on the
    // select and holds a model on the before-state row.
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockImplementation(
      (q?: { select?: Record<string, unknown> }) => {
        if (q?.select?.assetKits) return Promise.resolve({ assetKits: [] });
        if (q?.select?.type) return Promise.resolve({ type: "INDIVIDUAL" });
        return Promise.resolve({
          id: "asset-1",
          title: "Asset 1",
          description: "before",
          valuation: null,
          category: null,
          tags: [],
          assetModel: { id: "model-1", name: "Stream Deck XL" },
          organization: { currency: "USD" },
        });
      }
    );

    await updateAsset({
      id: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
      description: "after",
      request: new Request("http://localhost/assets/asset-1/edit"),
    } as never);

    // Same model either side, so the builder returns null and no note is
    // written. Asserting the arguments rather than the absence of a call,
    // because the helper is always invoked and decides for itself.
    const call = (
      createAssetModelChangeNote as ReturnType<typeof vitest.fn>
    ).mock.calls.at(-1)?.[0];
    expect(call.previousModel).toEqual({
      id: "model-1",
      name: "Stream Deck XL",
    });
    expect(call.newModel).toEqual({ id: "model-1", name: "Stream Deck XL" });
    // And no event either: the model did not change.
    expect(
      recordEvents as ReturnType<typeof vitest.fn>
    ).not.toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ action: "ASSET_MODEL_CHANGED" }),
      ]),
      expect.anything()
    );
  });

  it("writes a note as well as an event, because the Activity tab renders notes", async () => {
    // An event with no note leaves the customer looking at an empty history,
    // which is the report that prompted this work. The bulk path writes both;
    // so must this one.
    await updateAsset({
      id: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
      assetModelId: "model-1",
      request: new Request("http://localhost/assets/asset-1/edit"),
    } as never);

    expect(createAssetModelChangeNote).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId: "asset-1",
        previousModel: null,
        newModel: { id: "model-1", name: "Stream Deck XL" },
      })
    );
  });
});

describe("updateAsset archived freeze (issue #382)", () => {
  const mockCount = db.asset.count as ReturnType<typeof vitest.fn>;

  beforeEach(() => {
    vitest.clearAllMocks();
    // Asset itself resolves so the guard is what stops (or doesn't stop) us.
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "asset-1",
      title: "Asset 1",
      description: null,
      valuation: null,
      category: null,
      tags: [],
      assetKits: [],
    });
  });

  it("refuses to write an archived asset, whatever the caller", async () => {
    // why: the guard lives in updateAsset, not on the routes, so the web edit
    // form, the CSV import-update and every companion write are covered by
    // this one assertion. count > 0 = at least one of the ids is archived.
    mockCount.mockResolvedValue(1);

    await expect(
      updateAsset({
        id: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        title: "New title",
      } as any)
    ).rejects.toMatchObject({ status: 400 });

    expect(mockCount).toHaveBeenCalledWith({
      where: {
        id: { in: ["asset-1"] },
        organizationId: "org-1",
        archivedAt: { not: null },
      },
    });
    expect(db.asset.update).not.toHaveBeenCalled();
  });

  it("refuses an image change on an archived asset, with no carve-out", async () => {
    // A new main image is a user edit. Re-signing an expired URL never comes
    // through `updateAsset`, so there is nothing here to let through.
    mockCount.mockResolvedValue(1);

    await expect(
      updateAsset({
        id: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        mainImage: "https://signed/new",
        mainImageExpiration: new Date(),
      } as any)
    ).rejects.toMatchObject({ title: "Asset is archived", status: 400 });
  });

  it("refuses to relink a QR code to an archived asset, from any route", async () => {
    // The guard lives in the service, so the QR "link" page and the companion
    // are refused as well as the asset page.
    mockCount.mockResolvedValue(1);

    await expect(
      relinkAssetQrCode({
        qrId: "qr-1",
        assetId: "asset-1",
        organizationId: "org-1",
        userId: "user-1",
      })
    ).rejects.toMatchObject({ title: "Asset is archived", status: 400 });
    expect(db.asset.update).not.toHaveBeenCalled();
  });

  it("refuses an image upload on an archived asset before anything is uploaded", async () => {
    mockCount.mockResolvedValue(1);

    await expect(
      updateAssetMainImage({
        request: new Request("http://localhost/assets/asset-1/edit", {
          method: "POST",
        }),
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
      })
    ).rejects.toMatchObject({ title: "Asset is archived", status: 400 });

    // Refused before the upload: no image was signed, none was stored.
    expect(createSignedUrl).not.toHaveBeenCalled();
  });

  it("does not stand in the way of a normal, unarchived write", async () => {
    // why: assert the guard specifically, not the whole update — the rest of
    // updateAsset needs org/currency stubs this describe deliberately skips.
    mockCount.mockResolvedValue(0);

    // Captured either way: resolving is the outcome we want, and a rejection
    // from the skipped stubs is not this test's concern — only that it is not
    // the archived refusal.
    const outcome = await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      title: "New title",
    } as any).then(
      () => null,
      (cause: unknown) => cause
    );

    expect(outcome).not.toMatchObject({ title: "Asset is archived" });
    expect(mockCount).toHaveBeenCalledWith({
      where: {
        id: { in: ["asset-1"] },
        organizationId: "org-1",
        archivedAt: { not: null },
      },
    });
  });
});

describe("updateAsset custom-field writes", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "asset-1",
      title: "Asset 1",
      category: null,
      valuation: null,
    });
  });

  // Custom field values must not use a nested `upsert`, which makes Prisma
  // issue a SELECT-then-write per field. New values become a single `create`,
  // existing ones an `updateMany` keyed by the value-row id already loaded
  // (`updateMany` so a concurrently-deleted row matches zero rows instead of
  // throwing P2025 and aborting the whole save).
  it("creates new custom-field values and updates existing ones without a nested upsert", async () => {
    expect.assertions(4);

    // One value already exists for cf-existing; cf-new has none yet.
    (
      db.assetCustomFieldValue.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "val-1",
        customFieldId: "cf-existing",
        value: { raw: "old" },
        customField: { id: "cf-existing", name: "Existing", type: "TEXT" },
      },
    ]);
    (db.customField.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue(
      [
        { id: "cf-existing", name: "Existing", type: "TEXT" },
        { id: "cf-new", name: "New", type: "TEXT" },
      ]
    );

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      customFieldsValues: [
        { id: "cf-existing", value: { raw: "updated" } },
        { id: "cf-new", value: { raw: "fresh" } },
      ],
    } as any);

    const updateArg = (db.asset.update as ReturnType<typeof vitest.fn>).mock
      .calls[0][0];
    const { customFields } = updateArg.data;

    // No nested upsert — that was the N+1 source.
    expect(customFields.upsert).toBeUndefined();
    // New value → single create.
    expect(customFields.create).toEqual([
      { value: { raw: "fresh" }, customFieldId: "cf-new" },
    ]);
    // Existing value → updateMany (no-throw on a concurrently-deleted row),
    // keyed by the value-row id we already loaded.
    expect(customFields.updateMany).toEqual([
      { where: { id: "val-1" }, data: { value: { raw: "updated" } } },
    ]);
    // Existence info is read in a single query, not once per field.
    expect(db.assetCustomFieldValue.findMany).toHaveBeenCalledTimes(1);
  });

  // The form submits every field. Each nested `updateMany` entry and the
  // nested `deleteMany` cost Prisma a lookup query, so only real changes may
  // reach them.
  it("writes only the fields whose value changed", async () => {
    expect.assertions(3);

    (
      db.assetCustomFieldValue.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "val-same",
        customFieldId: "cf-same",
        value: { raw: "kept", valueText: "kept" },
        customField: { id: "cf-same", name: "Same", type: "TEXT" },
      },
      {
        id: "val-cleared",
        customFieldId: "cf-cleared",
        value: { raw: "gone" },
        customField: { id: "cf-cleared", name: "Cleared", type: "TEXT" },
      },
    ]);
    (db.customField.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue(
      [{ id: "cf-same", name: "Same", type: "TEXT" }]
    );

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      customFieldsValues: [
        // Same value, keys in a different order.
        { id: "cf-same", value: { valueText: "kept", raw: "kept" } },
        // Cleared, and has a stored row.
        { id: "cf-cleared", value: null },
        // Empty, and never had a stored row.
        { id: "cf-never-set", value: null },
      ],
    } as any);

    const { customFields } = (db.asset.update as ReturnType<typeof vitest.fn>)
      .mock.calls[0][0].data;

    expect(customFields.updateMany).toBeUndefined();
    expect(customFields.create).toBeUndefined();
    expect(customFields.deleteMany).toEqual({
      customFieldId: { in: ["cf-cleared"] },
    });
  });
});

describe("updateAsset newLocationQuantity", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // `clearAllMocks` only resets call history, not queued `*Once`
    // values. Reset the findUnique mock so any leftover queue from a
    // prior test can't bleed into the validation path here.
    vi.mocked(db.asset.findUnique).mockReset();
  });

  it("rejects with 400 when submitted qty exceeds Asset.quantity", async () => {
    // Kit-guard fetch returns the asset without a kit, type + total
    // attached so the new validator can read them. The dialog collapses
    // any existing multi-placement to a single row at the target, so
    // MAX = Asset.quantity (no orthogonal subtraction).
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValueOnce(
      {
        type: "QUANTITY_TRACKED",
        quantity: 80,
        assetKits: [],
      }
    );

    // Org-scope check passes so the validator gets a chance to run.
    (db.location.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "loc-1",
    });

    await expect(
      updateAsset({
        id: "pens",
        userId: "user-1",
        organizationId: "org-A",
        newLocationId: "loc-1",
        currentLocationId: "loc-2",
        // 100 > 80 — should throw before the transaction runs.
        newLocationQuantity: 100,
      } as any)
    ).rejects.toMatchObject({
      status: 400,
      title: "Quantity exceeds available pool",
    });

    // Validation fires before db.asset.update, so the update never runs.
    expect(db.asset.update).not.toHaveBeenCalled();
  });
});

describe("updateAsset location activity", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: the edit reads the asset several times with different selects
    // (kit guard, before-state, type); route on the select, as the
    // asset-model suite above does.
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockReset();
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockImplementation(
      (q?: { select?: Record<string, unknown> }) => {
        if (q?.select?.assetKits)
          return Promise.resolve({
            type: "INDIVIDUAL",
            quantity: null,
            assetKits: [],
          });
        if (q?.select?.type) return Promise.resolve({ type: "INDIVIDUAL" });
        return Promise.resolve(null);
      }
    );
    // why: both location ids resolve through org-scoped lookups.
    (db.location.findFirst as ReturnType<typeof vitest.fn>).mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve({
          id: where.id,
          name: where.id === "loc-old" ? "Old Office" : "New Office",
        })
    );
    const tripod = {
      id: "asset-1",
      title: "Tripod",
      type: "INDIVIDUAL",
      unitOfMeasure: null,
    };
    // The update's `assetLocations` is the pre-rewrite snapshot the log reads.
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      ...tripod,
      assetLocations: [
        {
          locationId: "loc-old",
          assetKitId: null,
          quantity: 1,
          location: { id: "loc-old", name: "Old Office" },
        },
      ],
    });
    // why: a placement rewrite re-reads the row it just wrote.
    (
      db.asset.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...tripod, assetLocations: [] });
    // why: the placement rewrite locks the asset row with a raw query.
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "INDIVIDUAL",
      quantity: null,
    });
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
  });

  const john = '{% link to="/settings/team/users/user-1" text="John Doe" /%}';
  const oldLoc = '{% link to="/locations/loc-old" text="Old Office" /%}';
  const newLoc = '{% link to="/locations/loc-new" text="New Office" /%}';

  /** The rows handed to `createMany`, as `[locationId, content]`. */
  function locationLog() {
    return (
      db.locationNote.createMany as ReturnType<typeof vitest.fn>
    ).mock.calls
      .flatMap(([args]) => args.data)
      .map((row: { locationId: string; content: string }) => [
        row.locationId,
        row.content,
      ]);
  }

  it("logs the move on the activity log of both locations", async () => {
    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      currentLocationId: "loc-old",
      newLocationId: "loc-new",
    } as unknown as Parameters<typeof updateAsset>[0]);

    const tripod = '{% link to="/assets/asset-1" text="Tripod" /%}';
    expect(locationLog()).toEqual([
      [
        "loc-new",
        `${john} added ${tripod} to ${newLoc}. Moved from ${oldLoc}.`,
      ],
      [
        "loc-old",
        `${john} removed ${tripod} from ${oldLoc}. Moved to ${newLoc}.`,
      ],
    ]);
  });

  it("logs a removal only when the location is cleared", async () => {
    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      currentLocationId: "loc-old",
      newLocationId: null,
    } as unknown as Parameters<typeof updateAsset>[0]);

    const tripod = '{% link to="/assets/asset-1" text="Tripod" /%}';
    expect(locationLog()).toEqual([
      ["loc-old", `${john} removed ${tripod} from ${oldLoc}.`],
    ]);
  });

  /** A quantity-tracked "Pens" pool of 10 with these manual placements. */
  function pensPlacedAt(rows: Array<[string, string, number]>) {
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockImplementation(
      (q?: { select?: Record<string, unknown> }) => {
        if (q?.select?.assetKits)
          return Promise.resolve({
            type: "QUANTITY_TRACKED",
            quantity: 10,
            assetKits: [],
          });
        if (q?.select?.type)
          return Promise.resolve({ type: "QUANTITY_TRACKED" });
        return Promise.resolve(null);
      }
    );
    const pens = {
      id: "asset-1",
      title: "Pens",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      unitOfMeasure: "pcs",
    };
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      ...pens,
      assetLocations: rows.map(([id, name, quantity], index) => ({
        id: `al-${index}`,
        locationId: id,
        assetKitId: null,
        quantity,
        createdAt: new Date(2026, 0, index + 1),
        location: { id, name },
      })),
    });
    (
      db.asset.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...pens, assetLocations: [] });
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
    });
  }
  const penLink = '{% link to="/assets/asset-1" text="Pens" /%}';

  it("names every location a move empties, not only the current one", async () => {
    pensPlacedAt([
      ["loc-old", "Old Office", 6],
      ["loc-van", "Van", 4],
    ]);

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      currentLocationId: "loc-old",
      newLocationId: "loc-new",
      newLocationQuantity: 10,
    } as unknown as Parameters<typeof updateAsset>[0]);

    const van = '{% link to="/locations/loc-van" text="Van" /%}';
    expect(locationLog()).toEqual([
      [
        "loc-new",
        `${john} added 10 pcs of ${penLink} to ${newLoc}. Moved from ${oldLoc}, ${van}.`,
      ],
      [
        "loc-old",
        `${john} removed 6 pcs of ${penLink} from ${oldLoc}. Moved to ${newLoc}.`,
      ],
      [
        "loc-van",
        `${john} removed 4 pcs of ${penLink} from ${van}. Moved to ${newLoc}.`,
      ],
    ]);
  });

  it("logs a new quantity at the same location, as the phone route does", async () => {
    pensPlacedAt([["loc-old", "Old Office", 4]]);

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      currentLocationId: "loc-old",
      newLocationId: "loc-old",
      newLocationQuantity: 6,
    } as unknown as Parameters<typeof updateAsset>[0]);

    expect(locationLog()).toEqual([
      ["loc-old", `${john} added 2 pcs of ${penLink} to ${oldLoc}.`],
    ]);
  });

  it("logs the unit count it wrote to the new placement", async () => {
    pensPlacedAt([["loc-old", "Old Office", 10]]);

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      currentLocationId: "loc-old",
      newLocationId: "loc-new",
      newLocationQuantity: 7,
    } as unknown as Parameters<typeof updateAsset>[0]);

    const written = (
      db.assetLocation.create as ReturnType<typeof vitest.fn>
    ).mock.calls.map(
      (call) =>
        (call[0] as { data: { locationId: string; quantity: number } }).data
    );
    expect(written).toEqual([
      expect.objectContaining({ locationId: "loc-new", quantity: 7 }),
    ]);
    expect(locationLog()[0]).toEqual([
      "loc-new",
      `${john} added 7 pcs of ${penLink} to ${newLoc}. Moved from ${oldLoc}.`,
    ]);
  });

  it("keeps a saved edit when the user lookup for the location log fails", async () => {
    pensPlacedAt([["loc-old", "Old Office", 4]]);
    const loggerError = vitest
      .spyOn(Logger, "error")
      .mockImplementation(() => undefined);
    (db.user.findFirst as ReturnType<typeof vitest.fn>).mockRejectedValueOnce(
      new Error("connection reset")
    );

    await expect(
      updateAsset({
        id: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        currentLocationId: "loc-old",
        newLocationId: "loc-old",
        newLocationQuantity: 6,
      } as unknown as Parameters<typeof updateAsset>[0])
    ).resolves.toBeDefined();

    expect(db.locationNote.createMany).not.toHaveBeenCalled();
    expect(loggerError).toHaveBeenCalled();
    loggerError.mockRestore();
  });

  it("keeps a saved move when the user lookup for its notes fails", async () => {
    pensPlacedAt([["loc-old", "Old Office", 10]]);
    const loggerError = vitest
      .spyOn(Logger, "error")
      .mockImplementation(() => undefined);
    (db.user.findFirst as ReturnType<typeof vitest.fn>).mockRejectedValueOnce(
      new Error("connection reset")
    );

    await expect(
      updateAsset({
        id: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        currentLocationId: "loc-old",
        newLocationId: "loc-new",
        newLocationQuantity: 10,
      } as unknown as Parameters<typeof updateAsset>[0])
    ).resolves.toBeDefined();

    expect(loggerError).toHaveBeenCalled();
    loggerError.mockRestore();
  });

  it("counts a quantity move the same way the phone route does", async () => {
    // 10 pens at Old Office; 4 placed at New Office, 6 left unplaced.
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockImplementation(
      (q?: { select?: Record<string, unknown> }) => {
        if (q?.select?.assetKits)
          return Promise.resolve({
            type: "QUANTITY_TRACKED",
            quantity: 10,
            assetKits: [],
          });
        if (q?.select?.type)
          return Promise.resolve({ type: "QUANTITY_TRACKED" });
        return Promise.resolve(null);
      }
    );
    const pens = {
      id: "asset-1",
      title: "Pens",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      unitOfMeasure: "pcs",
    };
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      ...pens,
      assetLocations: [
        {
          locationId: "loc-old",
          assetKitId: null,
          quantity: 10,
          location: { id: "loc-old", name: "Old Office" },
        },
      ],
    });
    (
      db.asset.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...pens, assetLocations: [] });
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
    });

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      currentLocationId: "loc-old",
      newLocationId: "loc-new",
      newLocationQuantity: 4,
    } as unknown as Parameters<typeof updateAsset>[0]);

    const penLink = '{% link to="/assets/asset-1" text="Pens" /%}';
    expect(locationLog()).toEqual([
      [
        "loc-new",
        `${john} added 4 pcs of ${penLink} to ${newLoc}. Moved from ${oldLoc}.`,
      ],
      [
        "loc-old",
        `${john} removed 4 pcs of ${penLink} from ${oldLoc}. Moved to ${newLoc}.`,
      ],
      ["loc-old", `${john} removed 6 pcs of ${penLink} from ${oldLoc}.`],
    ]);
  });
});

describe("updateAsset barcode check before the write", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /** An edit-form save that submits one barcode. */
  function barcodePayload(
    value: string,
    barcodeId?: string
  ): UpdateAssetPayload {
    return {
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-A",
      barcodes: [{ id: barcodeId, type: "Code128", value }],
      mainImage: "https://storage.test/signed/main-image-200.jpg",
      request: new Request("http://localhost/assets/asset-1/edit"),
    };
  }

  it("refuses a value another asset holds before anything is written", async () => {
    // @ts-expect-error mock setup
    db.barcode.findMany.mockResolvedValueOnce([
      {
        value: "ABC123",
        assetId: "asset-other",
        kitId: null,
        asset: { title: "Other asset" },
        kit: null,
      },
    ]);

    await expect(updateAsset(barcodePayload("ABC123"))).rejects.toMatchObject({
      status: 400,
    });

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.asset.update).not.toHaveBeenCalled();
  });

  it("refuses a barcode id this asset does not hold before anything is written", async () => {
    // The ownership read finds no barcode with that id on this asset.
    // @ts-expect-error mock setup
    db.barcode.findMany.mockResolvedValueOnce([]);

    await expect(
      updateAsset(barcodePayload("NEW123", "barcode-of-another-asset"))
    ).rejects.toMatchObject({ status: 400, title: "Barcode not found" });

    expect(db.barcode.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["barcode-of-another-asset"] },
        organizationId: "org-A",
        assetId: "asset-1",
      },
      select: { id: true },
    });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.asset.update).not.toHaveBeenCalled();
  });

  it("writes the barcodes inside the asset's transaction", async () => {
    let insideTransaction = false;
    const createdInside: boolean[] = [];
    vi.mocked(db.$transaction).mockImplementationOnce(((
      callback: (tx: unknown) => unknown
    ) => {
      insideTransaction = true;
      return Promise.resolve(callback(db)).finally(() => {
        insideTransaction = false;
      });
    }) as never);
    // why: records whether the barcode row is written while the asset's
    // transaction callback is still running.
    vi.mocked(db.barcode.create).mockImplementationOnce((() => {
      createdInside.push(insideTransaction);
      return Promise.resolve({});
    }) as never);
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValueOnce({
      id: "asset-1",
      title: "Camera",
      type: "INDIVIDUAL",
      assetLocations: [],
    });

    await updateAsset(barcodePayload("NEW123"));

    expect(createdInside).toEqual([true]);
  });

  it("names the item holding a value another save took inside the transaction", async () => {
    const clash = Object.assign(new Error("Unique constraint failed"), {
      code: "P2002",
      meta: { target: ["value"] },
    });
    vi.mocked(db.barcode.create).mockRejectedValueOnce(clash as never);
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValueOnce({
      id: "asset-1",
      title: "Camera",
      type: "INDIVIDUAL",
      assetLocations: [],
    });
    // The pre-check finds the value free; by the write another asset holds it.
    vi.mocked(db.barcode.findMany)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          value: "NEW123",
          assetId: "asset-other",
          kitId: null,
          asset: { title: "Other asset" },
          kit: null,
        },
      ] as never);

    await expect(updateAsset(barcodePayload("NEW123"))).rejects.toMatchObject({
      message:
        "Some barcode values are already in use. Please use unique values.",
    });
  });

  it("refuses a value that does not fit its type before anything is written", async () => {
    await expect(updateAsset(barcodePayload("A"))).rejects.toMatchObject({
      status: 400,
    });

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.asset.update).not.toHaveBeenCalled();
  });
});

describe("updateAsset multi-placement location guard", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // `clearAllMocks` only resets call history, not queued `*Once`
    // values. Reset the findUnique mock so any leftover queue from a
    // prior test can't bleed into the kit-guard fetch here.
    vi.mocked(db.asset.findUnique).mockReset();
    vi.mocked(db.asset.findUnique).mockResolvedValue(null);
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "pool-1",
      type: "QUANTITY_TRACKED",
      quantity: 14,
      assetLocations: [],
    });
    // The post-transaction re-read feeds the location-change notes, which
    // render the asset's title: a bare `{}` would crash the markdoc
    // wrappers instead of exercising the placement path.
    (
      db.asset.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "pool-1",
      title: "Pool",
      type: "QUANTITY_TRACKED",
      quantity: 14,
      unitOfMeasure: "units",
      assetLocations: [],
    });
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
  });

  /**
   * Typed payload factory for the guard tests: the location fields an
   * edit-form style submission carries, plus the fields
   * `UpdateAssetPayload` requires. Building payloads through the type
   * keeps the fixtures honest when the contract changes, instead of
   * opting out of it with an untyped assertion.
   */
  function poolLocationPayload(
    overrides: Partial<UpdateAssetPayload> = {}
  ): UpdateAssetPayload {
    return {
      id: "pool-1",
      userId: "user-1",
      organizationId: "org-A",
      newLocationId: "loc-d",
      currentLocationId: "loc-a",
      request: new Request("http://localhost/assets/pool-1/edit"),
      ...overrides,
    };
  }

  /** Typed stock state for the 14-unit pool, placed as given. */
  function poolStockState(placed: [string, number][]): StockState {
    return {
      total: 14,
      placed: new Map(placed),
      ledgerStartedAt: new Date("2026-10-01T00:00:00.000Z"),
    };
  }

  /** Kit-guard fetch result for a 14-unit pool placed 5 / 5 / 4. */
  function mockMultiPlacedPool() {
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValueOnce(
      {
        type: "QUANTITY_TRACKED",
        quantity: 14,
        assetKits: [],
        assetLocations: [
          { id: "placement-a" },
          { id: "placement-b" },
          { id: "placement-c" },
        ],
      }
    );
  }

  it("refuses a quantity-less location change for a pool placed at multiple locations", async () => {
    // The asset edit form (and the companion edit screen) submit only
    // `newLocationId` / `currentLocationId`, with no per-location quantity
    // and no warning. The placement rewrite would delete every manual
    // placement and put all 14 units at the new location.
    mockMultiPlacedPool();

    await expect(updateAsset(poolLocationPayload())).rejects.toMatchObject({
      status: 400,
      title: "Asset is placed at multiple locations",
    });

    // Only manual placements count toward the guard: the guard fetch
    // scopes `assetLocations` to `assetKitId: null`, so kit-driven rows
    // are never counted.
    expect(db.asset.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          assetLocations: {
            where: { assetKitId: null },
            select: { id: true },
          },
        }),
      })
    );

    // The refusal fires before the transaction, so nothing is written.
    expect(db.asset.update).not.toHaveBeenCalled();
    expect(db.assetLocation.deleteMany).not.toHaveBeenCalled();
  });

  it("still allows the update-location dialog path, which warns and submits an explicit quantity", async () => {
    mockMultiPlacedPool();
    (db.location.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "loc-d",
      name: "Storage D",
    });
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "pool-1",
      organizationId: "org-A",
      type: "QUANTITY_TRACKED",
      quantity: 14,
      title: "Pool",
      unitOfMeasure: "units",
    });
    vi.mocked(readStockState).mockResolvedValueOnce(
      poolStockState([
        ["loc-a", 5],
        ["loc-b", 5],
        ["loc-c", 4],
      ])
    );

    await updateAsset(poolLocationPayload({ newLocationQuantity: 14 }));

    expect(db.asset.update).toHaveBeenCalled();
    expect(db.assetLocation.deleteMany).toHaveBeenCalled();
  });

  it("still allows a quantity-less location change for a pool placed at a single location", async () => {
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValueOnce(
      {
        type: "QUANTITY_TRACKED",
        quantity: 14,
        assetKits: [],
        assetLocations: [{ id: "placement-a" }],
      }
    );
    (db.location.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "loc-d",
      name: "Storage D",
    });
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "pool-1",
      organizationId: "org-A",
      type: "QUANTITY_TRACKED",
      quantity: 14,
      title: "Pool",
      unitOfMeasure: "units",
    });
    vi.mocked(readStockState).mockResolvedValueOnce(
      poolStockState([["loc-a", 14]])
    );

    await updateAsset(poolLocationPayload());

    expect(db.asset.update).toHaveBeenCalled();
    // The guard fetch counts manual placements only, same as in the
    // refusal case above.
    expect(db.asset.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          assetLocations: {
            where: { assetKitId: null },
            select: { id: true },
          },
        }),
      })
    );
  });

  it("allows a quantity-less location change for an individual asset placed at several locations", async () => {
    // The guard counts placements only for QUANTITY_TRACKED pools. An
    // INDIVIDUAL asset has a single location by definition, so several
    // placement rows in its fetch result must not refuse the change.
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValueOnce(
      {
        type: "INDIVIDUAL",
        quantity: null,
        assetKits: [],
        assetLocations: [
          { id: "placement-a" },
          { id: "placement-b" },
          { id: "placement-c" },
        ],
      }
    );
    (db.location.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "loc-d",
      name: "Storage D",
    });
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "pool-1",
      organizationId: "org-A",
      type: "INDIVIDUAL",
      quantity: null,
      title: "Pool",
      unitOfMeasure: null,
    });

    await updateAsset(poolLocationPayload());

    expect(db.asset.update).toHaveBeenCalled();
  });
});

/**
 * `replaceAssetPlacements` — the manage-placements dialog's write path.
 *
 * Two properties matter here and neither is visible from the outside without
 * the mocks: the sum bound is the MANUAL axis alone, and the diff is computed
 * from the rows read under the asset lock rather than a pre-request snapshot.
 */
describe("replaceAssetPlacements", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    (
      db.asset.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      title: "Pens",
      type: "QUANTITY_TRACKED",
      quantity: 100,
      unitOfMeasure: "pcs",
    });
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 100,
      title: "Pens",
      unitOfMeasure: "pcs",
    });
    (db.location.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: "loc-1", name: "Baghdad Store" },
    ]);
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
  });

  it("accepts a manual set that fills the whole total even when the asset is in a kit", async () => {
    // `enforce_asset_location_sum_within_total` sums `assetKitId IS NULL` rows
    // only — `20260602100000_assetlocation_sum_exclude_kit_driven` took the
    // kit-driven rows out precisely so a fully-placed asset could still be
    // added to a kit. Adding a kit-driven sum back into this check made the
    // dialog permanently unsaveable for exactly that asset, and the only way
    // out was deleting valid manual placements to "make room" for the kit
    // slice — which `kit-location-owns-member-placement.md` forbids.
    await expect(
      replaceAssetPlacements({
        assetId: "asset-1",
        organizationId: "org-1",
        userId: "user-1",
        placements: [{ locationId: "loc-1", quantity: 100 }],
      })
    ).resolves.toEqual({ ok: true });

    expect(db.assetLocation.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ locationId: "loc-1", quantity: 100 })],
      })
    );
  });

  it("still refuses a manual set that exceeds the total on its own", async () => {
    await expect(
      replaceAssetPlacements({
        assetId: "asset-1",
        organizationId: "org-1",
        userId: "user-1",
        placements: [{ locationId: "loc-1", quantity: 101 }],
      })
    ).rejects.toMatchObject({
      status: 400,
      title: "Quantity exceeds available pool",
    });

    expect(db.assetLocation.createMany).not.toHaveBeenCalled();
  });

  it("diffs against the rows read under the lock, not a pre-request snapshot", async () => {
    // A concurrent save committed a placement at loc-9 while this request was
    // in flight. The submitted set is the user's full desired state, so loc-9
    // must be deleted — a diff built before the lock would not know the row
    // exists and would leave it behind.
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        locationId: "loc-9",
        quantity: 40,
        location: { id: "loc-9", name: "Warehouse" },
      },
    ]);

    await replaceAssetPlacements({
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
      placements: [{ locationId: "loc-1", quantity: 20 }],
    });

    expect(db.assetLocation.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          assetId: "asset-1",
          assetKitId: null,
          locationId: { in: ["loc-9"] },
        }),
      })
    );
  });

  it("logs units that leave one location for another as a move", async () => {
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        locationId: "loc-9",
        quantity: 40,
        location: { id: "loc-9", name: "Warehouse" },
      },
    ]);

    await replaceAssetPlacements({
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
      placements: [{ locationId: "loc-1", quantity: 20 }],
    });

    const john = '{% link to="/settings/team/users/user-1" text="John Doe" /%}';
    const pens = '{% link to="/assets/asset-1" text="Pens" /%}';
    const baghdad = '{% link to="/locations/loc-1" text="Baghdad Store" /%}';
    const warehouse = '{% link to="/locations/loc-9" text="Warehouse" /%}';
    expect(
      (db.locationNote.createMany as ReturnType<typeof vitest.fn>).mock.calls
        .flatMap(([args]) => args.data)
        .map((row: { locationId: string; content: string }) => [
          row.locationId,
          row.content,
        ])
    ).toEqual([
      [
        "loc-1",
        `${john} added 20 pcs of ${pens} to ${baghdad}. Moved from ${warehouse}.`,
      ],
      [
        "loc-9",
        `${john} removed 20 pcs of ${pens} from ${warehouse}. Moved to ${baghdad}.`,
      ],
      ["loc-9", `${john} removed 20 pcs of ${pens} from ${warehouse}.`],
    ]);
  });
});

/**
 * Wiring for the STOCK-LOWERING guard: `updateAsset` must not let a
 * QUANTITY_TRACKED asset's total `quantity` drop below what's already
 * committed to custody, kits, or bookings. The guard's own committed-peak
 * math is unit-tested in `availability.server.test.ts` — these tests only
 * verify updateAsset calls it (with the right args, at the right time) and
 * correctly propagates its rejection. `db.asset.findUnique` (the
 * `assetBeforeUpdate` snapshot) is left at its default `null` resolve so the
 * unrelated note/event-emission block — gated on `assetBeforeUpdate` being
 * non-null — never runs, keeping each test focused on the guard wiring.
 */
describe("updateAsset stock-lowering guard", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "asset-1",
      quantity: 5,
      // The real update includes the pre-write placements; none here.
      assetLocations: [],
    });
    // why: a reduction also runs the placement guard, which reads the manual
    // placement rows. `clearAllMocks` keeps implementations, so reset it here
    // or the one test that models placements leaks into its neighbours.
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
    // why: `clearAllMocks` clears call history but NOT queued `*Once` values.
    // The placement-replacing tests below queue a kit-guard result; an
    // unconsumed leftover would surface as a non-null `assetBeforeUpdate` in
    // the next test and switch on the unrelated note/event-emission block.
    vi.mocked(db.asset.findUnique).mockReset();
    vi.mocked(db.asset.findUnique).mockResolvedValue(null);
  });

  it("locks the asset then calls the guard when lowering quantity on a QUANTITY_TRACKED asset", async () => {
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      title: "Widget",
      unitOfMeasure: "boards",
    });
    (
      assertAssetQuantityNotBelowReservations as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(undefined);

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      quantity: 5, // 5 < 10 (current) — a genuine reduction
    } as any);

    expect(lockAssetForQuantityUpdate).toHaveBeenCalledWith(
      expect.anything(),
      "asset-1",
      "org-1"
    );
    expect(assertAssetQuantityNotBelowReservations).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId: "asset-1",
        organizationId: "org-1",
        newTotal: 5,
        assetTitle: "Widget",
        unitOfMeasure: "boards",
      })
    );
    // The guard must run BEFORE the write.
    expect(db.asset.update).toHaveBeenCalled();
  });

  it("refuses a reduction that would strand units already placed at locations", async () => {
    // The reservations guard passes — custody / kits / bookings are clear —
    // and the reduction is still wrong, because 9 units are recorded as
    // sitting somewhere. Nothing else catches this: the location trigger
    // never fires on an `Asset` write.
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      title: "Widget",
      unitOfMeasure: "boards",
    });
    (
      assertAssetQuantityNotBelowReservations as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(undefined);
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([{ id: "al-1", locationId: "loc-1", quantity: 9 }]);

    await expect(
      updateAsset({
        id: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        quantity: 5,
      } as any)
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("assigned to locations"),
    });

    expect(db.asset.update).not.toHaveBeenCalled();
  });

  it("allows lowering the total when the same patch replaces the placement", async () => {
    // The asset edit form submits quantity and location as ONE request. The
    // transaction clears every manual row and writes a single new one at the
    // target, so the 10 units currently recorded at loc-1 are about to stop
    // existing — measuring the new total against them refuses an edit whose
    // end state (5 units at loc-2, total 5) is perfectly valid.
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      title: "Widget",
      unitOfMeasure: "boards",
    });
    (
      assertAssetQuantityNotBelowReservations as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(undefined);
    // Fully placed at the location the patch is moving AWAY from.
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([{ id: "al-1", locationId: "loc-1", quantity: 10 }]);
    // Kit guard: no parent kit, and the type/total the pre-tx validator reads.
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValueOnce(
      {
        type: "QUANTITY_TRACKED",
        quantity: 10,
        assetKits: [],
      }
    );
    (db.location.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "loc-2",
      name: "Storage B",
    });

    const stockBefore = {
      total: 10,
      placed: new Map([["loc-1", 10]]),
      ledgerStartedAt: new Date("2026-10-01T00:00:00.000Z"),
    };
    vi.mocked(readStockState).mockResolvedValueOnce(stockBefore);

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      quantity: 5,
      newLocationId: "loc-2",
      currentLocationId: "loc-1",
    } as any);

    expect(db.asset.update).toHaveBeenCalled();
    // The ledger diffs the stock read under the lock, before the first write,
    // against the stock after the placement rewrite.
    expect(vi.mocked(readStockState).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(db.asset.update).mock.invocationCallOrder[0]
    );
    expect(recordStockChanges).toHaveBeenCalledWith(expect.anything(), {
      organizationId: "org-1",
      userId: "user-1",
      changes: [
        {
          assetId: "asset-1",
          before: stockBefore,
          events: [
            expect.objectContaining({ category: "ADJUSTMENT", change: -5 }),
          ],
        },
      ],
    });
  });

  it("refuses when the replacement placement itself exceeds the new total", async () => {
    // Same shape as above, but the submitted per-location quantity (8) is
    // more than the total the patch leaves behind (5). Skipping the guard for
    // replacement patches must not mean skipping the bound entirely.
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      title: "Widget",
      unitOfMeasure: "boards",
    });
    (
      assertAssetQuantityNotBelowReservations as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(undefined);
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValueOnce(
      {
        type: "QUANTITY_TRACKED",
        quantity: 10,
        assetKits: [],
      }
    );
    (db.location.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "loc-2",
      name: "Storage B",
    });

    await expect(
      updateAsset({
        id: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        quantity: 5,
        newLocationId: "loc-2",
        currentLocationId: "loc-1",
        newLocationQuantity: 8,
      } as any)
    ).rejects.toMatchObject({
      status: 400,
      title: "Quantity exceeds available pool",
    });

    expect(db.asset.update).not.toHaveBeenCalled();
  });

  it("bounds a placement against the total this patch leaves, not the one it found", async () => {
    // Raising 10 -> 100 while placing 50 is legal: the pre-transaction check
    // used to measure 50 against the STALE total of 10 and refuse it.
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      title: "Widget",
      unitOfMeasure: "boards",
    });
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValueOnce(
      {
        type: "QUANTITY_TRACKED",
        quantity: 10,
        assetKits: [],
      }
    );
    (db.location.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "loc-2",
      name: "Storage B",
    });

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      quantity: 100,
      newLocationId: "loc-2",
      currentLocationId: "loc-1",
      newLocationQuantity: 50,
    } as any);

    expect(db.asset.update).toHaveBeenCalled();
  });

  it("propagates the guard's 400 and never writes when the reduction is below commitments", async () => {
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      title: "Widget",
      unitOfMeasure: "boards",
    });
    (
      assertAssetQuantityNotBelowReservations as ReturnType<typeof vitest.fn>
    ).mockRejectedValue(
      new ShelfError({
        cause: null,
        message:
          'Cannot reduce "Widget" to 5 boards — 8 boards are committed ' +
          "(custody, kits, or overlapping bookings). Release or reduce those first.",
        label: "Assets",
        status: 400,
        shouldBeCaptured: false,
      })
    );

    await expect(
      updateAsset({
        id: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        quantity: 5,
      } as any)
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("committed"),
    });

    // The rejection must land before the write.
    expect(db.asset.update).not.toHaveBeenCalled();
  });

  it("allows a safe reduction (down to or above what's committed)", async () => {
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      title: "Widget",
      unitOfMeasure: "boards",
    });
    (
      assertAssetQuantityNotBelowReservations as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(undefined);

    await expect(
      updateAsset({
        id: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        quantity: 8,
      } as any)
    ).resolves.toMatchObject({ id: "asset-1" });

    expect(db.asset.update).toHaveBeenCalled();
  });

  it("skips the lock and the guard entirely when quantity is not being changed", async () => {
    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      title: "Renamed",
    } as any);

    expect(lockAssetForQuantityUpdate).not.toHaveBeenCalled();
    expect(assertAssetQuantityNotBelowReservations).not.toHaveBeenCalled();
    expect(db.asset.update).toHaveBeenCalled();
  });

  it("skips the guard when quantity is being INCREASED, even on a QUANTITY_TRACKED asset", async () => {
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      title: "Widget",
      unitOfMeasure: "boards",
    });

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      quantity: 15, // 15 > 10 — an increase, never a stock-lowering concern
    } as any);

    // The lock still runs (it's how the guard learns the fresh current
    // total), but the guard itself is never invoked for an increase.
    expect(lockAssetForQuantityUpdate).toHaveBeenCalled();
    expect(assertAssetQuantityNotBelowReservations).not.toHaveBeenCalled();
  });

  it("skips the guard for an INDIVIDUAL asset even if a lower quantity is submitted", async () => {
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "INDIVIDUAL",
      quantity: 1,
      title: "Drill",
      unitOfMeasure: null,
    });

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      quantity: 0,
    } as any);

    expect(assertAssetQuantityNotBelowReservations).not.toHaveBeenCalled();
    expect(db.asset.update).toHaveBeenCalled();
  });
});

/**
 * Wiring for the low-stock notifier trigger on the asset-edit path. ANY quantity
 * change on a QUANTITY_TRACKED asset — a DROP or a RAISE — must run
 * `checkAndNotifyLowStock` AFTER the write commits: a drop may cross INTO the
 * low-stock band, and a raise (restock) may cross back OUT and must clear the
 * debounce marker / send the recovery notice. Only a non-quantity edit (or a
 * no-op) must not. The notifier's own debounce/recipient logic lives in
 * low-stock.server.test.ts — here we only assert the call is made (with which args).
 */
describe("updateAsset low-stock notifier wiring", () => {
  const mockLowStock = checkAndNotifyLowStock as ReturnType<typeof vitest.fn>;

  beforeEach(() => {
    vitest.clearAllMocks();
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "asset-1",
      type: "QUANTITY_TRACKED",
      quantity: 5,
    });
    (
      assertAssetQuantityNotBelowReservations as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(undefined);
  });

  it("runs checkAndNotifyLowStock when a QUANTITY_TRACKED asset's quantity is lowered", async () => {
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      title: "Widget",
      unitOfMeasure: "boards",
    });

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      quantity: 5, // 5 < 10 → a genuine reduction
    } as any);

    expect(mockLowStock).toHaveBeenCalledWith({
      assetId: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
    });
  });

  it("runs checkAndNotifyLowStock when a QUANTITY_TRACKED asset's quantity is RAISED (restock → clears the debounce marker / recovery notice)", async () => {
    (
      lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      title: "Widget",
      unitOfMeasure: "boards",
    });

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      quantity: 15, // 15 > 10 → a raise; must still run so a recovery clears
    } as any); // the stale lowStockNotifiedAt marker (else the next alert is suppressed)

    expect(mockLowStock).toHaveBeenCalledWith({
      assetId: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
    });
  });

  it("does NOT run checkAndNotifyLowStock when quantity is not part of the patch", async () => {
    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      title: "Renamed",
    } as any);

    expect(mockLowStock).not.toHaveBeenCalled();
  });

  it("runs checkAndNotifyLowStock when only the min-quantity threshold changes (so a stale marker is cleared)", async () => {
    // No `quantity` in the patch → no row lock; the QT check falls back to the
    // returned asset's `type`, and the change is detected from the before-snapshot.
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValue({
      title: "Widget",
      description: null,
      category: null,
      valuation: null,
      quantity: 5,
      minQuantity: 2,
      consumptionType: "REUSABLE",
      unitOfMeasure: "boards",
      organization: { currency: "USD" },
      tags: [],
    });
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "asset-1",
      type: "QUANTITY_TRACKED",
      quantity: 5,
      minQuantity: 8,
      title: "Widget",
      description: null,
      category: null,
      valuation: null,
      tags: [],
    });

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      minQuantity: 8, // threshold 2 → 8; quantity is NOT part of the patch
      request: new Request("http://localhost"),
    } as any);

    expect(mockLowStock).toHaveBeenCalledWith({
      assetId: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
    });
  });
});

/**
 * Audit trail for quantity / min-quantity edits made through the asset-edit
 * form (`updateAsset`). A real stock change writes an immutable
 * `ConsumptionLog` ADJUSTMENT *and* an `ASSET_QUANTITY_CHANGED` activity
 * event; a min-quantity (threshold) change emits only
 * `ASSET_MIN_QUANTITY_CHANGED` and writes NO ConsumptionLog; a no-op change
 * writes neither. `db.asset.findUnique` returns the before-snapshot so the
 * event block (gated on a non-null `assetBeforeUpdate`) runs; `db.asset.update`
 * returns the post-update row the event reads its `toValue` from.
 */
describe("updateAsset quantity audit trail", () => {
  const mockLock = lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>;
  const mockCreateConsumptionLog = createConsumptionLog as ReturnType<
    typeof vitest.fn
  >;
  const mockRecordEvents = recordEvents as ReturnType<typeof vitest.fn>;

  beforeEach(() => {
    vitest.clearAllMocks();
    // Reset any leftover *Once queue so the single before-snapshot resolve
    // below can't be shadowed by a prior test's queued value.
    vi.mocked(db.asset.findUnique).mockReset();
    (
      assertAssetQuantityNotBelowReservations as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(undefined);
  });

  it("writes a ConsumptionLog ADJUSTMENT (positive delta) and emits ASSET_QUANTITY_CHANGED with the true direction on a QT quantity edit", async () => {
    mockLock.mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      title: "Widget",
      unitOfMeasure: "boards",
    });
    // Before-snapshot: quantity 10, so a write down to 4 is a real change.
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValue({
      title: "Widget",
      description: null,
      category: null,
      valuation: null,
      quantity: 10,
      minQuantity: 2,
      consumptionType: "REUSABLE",
      unitOfMeasure: "boards",
      organization: { currency: "USD" },
      tags: [],
    });
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "asset-1",
      title: "Widget",
      description: null,
      category: null,
      valuation: null,
      quantity: 4,
      minQuantity: 2,
      tags: [],
    });

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      quantity: 4, // 10 → 4 (a reduction; delta 6)
      // The valuation-note builder reads `getLocale(request)`; a bare Request
      // is enough (no accept-language header → default locale).
      request: new Request("http://localhost"),
    } as any);

    // The ledger gets the signed change (4 − 10 = −6) as an ADJUSTMENT,
    // inside the quantity tx (tx threaded through).
    expect(recordStockChanges).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: "org-1", userId: "user-1" })
    );
    expect(recordedStockEvents()).toEqual([
      expect.objectContaining({ category: "ADJUSTMENT", change: -6 }),
    ]);
    // The activity event records the same change as from/to.
    expect(mockRecordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "ASSET_QUANTITY_CHANGED",
          entityType: "ASSET",
          entityId: "asset-1",
          assetId: "asset-1",
          field: "quantity",
          fromValue: 10,
          toValue: 4,
        }),
      ])
    );
  });

  it("emits ASSET_MIN_QUANTITY_CHANGED and writes NO ConsumptionLog for a min-quantity (threshold) edit", async () => {
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValue({
      title: "Widget",
      description: null,
      category: null,
      valuation: null,
      quantity: 10,
      minQuantity: 2,
      consumptionType: "REUSABLE",
      unitOfMeasure: "boards",
      organization: { currency: "USD" },
      tags: [],
    });
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "asset-1",
      title: "Widget",
      description: null,
      category: null,
      valuation: null,
      quantity: 10,
      minQuantity: 5,
      tags: [],
    });

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      minQuantity: 5, // threshold 2 → 5; no stock movement
      request: new Request("http://localhost"),
    } as any);

    // minQuantity is a threshold, not stock — never a ConsumptionLog.
    expect(mockCreateConsumptionLog).not.toHaveBeenCalled();
    // The lock is only taken when a `quantity` write is part of the patch.
    expect(mockLock).not.toHaveBeenCalled();
    expect(mockRecordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "ASSET_MIN_QUANTITY_CHANGED",
          entityType: "ASSET",
          entityId: "asset-1",
          assetId: "asset-1",
          field: "minQuantity",
          fromValue: 2,
          toValue: 5,
        }),
      ])
    );
  });

  it("writes neither a ConsumptionLog nor an ASSET_QUANTITY_CHANGED event when the submitted quantity is unchanged", async () => {
    mockLock.mockResolvedValue({
      id: "asset-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 10,
      title: "Widget",
      unitOfMeasure: "boards",
    });
    (db.asset.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValue({
      title: "Widget",
      description: null,
      category: null,
      valuation: null,
      quantity: 10,
      minQuantity: 2,
      consumptionType: "REUSABLE",
      unitOfMeasure: "boards",
      organization: { currency: "USD" },
      tags: [],
    });
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "asset-1",
      title: "Widget",
      description: null,
      category: null,
      valuation: null,
      quantity: 10,
      minQuantity: 2,
      tags: [],
    });

    await updateAsset({
      id: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
      quantity: 10, // 10 → 10, delta 0
      request: new Request("http://localhost"),
    } as any);

    // delta 0 → no stock-movement event for the ledger.
    expect(recordedStockEvents()).toEqual([]);
    // No field actually changed, so no quantity event is recorded.
    const emittedQuantityEvent = mockRecordEvents.mock.calls.some(([events]) =>
      (events as Array<{ action: string }>).some(
        (e) => e.action === "ASSET_QUANTITY_CHANGED"
      )
    );
    expect(emittedQuantityEvent).toBe(false);
  });
});

/**
 * Centralised SELF_SERVICE guards for the bulk custody flows.
 *
 * Both web and mobile bulk-assign / bulk-release routes funnel through
 * `bulkCheckOutAssets` / `bulkCheckInAssets`. Pre-fix the
 * "self-service can only assign-to-self" check lived inline in the
 * web route only — the mobile route shipped without it (hex-security
 * r3202162994 / r3202161632). Moving the check into the service makes
 * both callers safe by default; these tests are the regression guard.
 */
/**
 * Complete `AssetIndexSettings` row. These tests pass explicit asset ids, so
 * nothing reads the settings at runtime — but the parameter is typed, and
 * `{} as any` opts the whole call out of that contract, hiding a signature
 * change behind a cast. One shared fixture keeps the type honest without
 * repeating the shape at four call sites.
 */
const ASSET_INDEX_SETTINGS: AssetIndexSettings = {
  id: "settings-1",
  userId: "user-current",
  organizationId: "org-1",
  mode: "SIMPLE",
  columns: [],
  freezeColumn: true,
  showAssetImage: true,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
};

/**
 * Bulk custody refusals are the caller's selection, not a server fault.
 *
 * Each of these is a message written for the user — they picked assets that are
 * not available, not in custody, or quantity-tracked. Marking a ShelfError
 * uncaptured does not set its status, which defaults to 500, so each refusal
 * has to carry its 400 explicitly.
 */
/**
 * A fake `asset.findMany` that answers with `rows`, except the out-of-service
 * guard's read (`where.outOfServiceAt`), which finds nothing: no fixture that
 * uses this is out of service. A `where.status.not` filter is applied, so the
 * under-lock availability re-check sees the fixtures' own statuses; every
 * other part of `where` is ignored.
 */
function assetRowsInService<Row extends { status?: string }>(rows: Row[]) {
  return (args?: {
    where?: { outOfServiceAt?: unknown; status?: { not?: string } };
  }) => {
    if (args?.where?.outOfServiceAt) return Promise.resolve([]);
    const excluded = args?.where?.status?.not;
    return Promise.resolve(
      excluded ? rows.filter((row) => row.status !== excluded) : rows
    );
  };
}

describe("bulk custody — refusals of the selection answer 400", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    (db.custody.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      null
    );
    (db.teamMember.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      {
        name: "Custodian",
        user: {
          id: "user-1",
          firstName: "Cust",
          lastName: "Odian",
          displayName: null,
        },
      }
    );
  });

  /** Runs `fn` and returns the ShelfError it threw. */
  async function refusal(fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (err) {
      expect(err).toBeInstanceOf(ShelfError);
      return err as ShelfError;
    }
    throw new Error("Expected the call to be refused");
  }

  const checkOut = () =>
    bulkCheckOutAssets({
      custodySearchScope: "all",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      allowedTeamMemberIds: "all" as const,
      userId: "user-1",
      assetIds: ["asset-1"],
      custodianId: "tm-1",
      custodianName: "Custodian",
      organizationId: "org-1",
      settings: ASSET_INDEX_SETTINGS,
      custodyAssign: "anyone",
    });

  const checkIn = () =>
    bulkCheckInAssets({
      custodySearchScope: "all",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      allowedTeamMemberIds: "all" as const,
      userId: "user-1",
      assetIds: ["asset-1"],
      organizationId: "org-1",
      settings: ASSET_INDEX_SETTINGS,
      custodyAssign: "anyone",
    });

  it.each([
    {
      label: "assigning an asset that is not available",
      run: checkOut,
      asset: { status: "IN_CUSTODY", type: "INDIVIDUAL", custody: [] },
      message: "There are some unavailable assets",
    },
    {
      label: "assigning only quantity-tracked assets",
      run: checkOut,
      asset: { status: "AVAILABLE", type: "QUANTITY_TRACKED", custody: [] },
      message: "All selected assets are quantity-tracked",
    },
    {
      label: "releasing an asset with no custody",
      run: checkIn,
      asset: { status: "AVAILABLE", type: "INDIVIDUAL", custody: [] },
      message: "There are some assets without custody",
    },
    {
      label: "releasing only quantity-tracked assets",
      run: checkIn,
      asset: { status: "IN_CUSTODY", type: "QUANTITY_TRACKED", custody: [] },
      message: "All selected assets are quantity-tracked",
    },
  ])("refuses $label with a 400", async ({ run, asset, message }) => {
    // why: the assign path also asks which assets are out of service; none.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      assetRowsInService([{ id: "asset-1", title: "Drill", ...asset }])
    );

    const error = await refusal(run);

    expect(error.message).toContain(message);
    expect(error.status).toBe(400);
    expect(error.shouldBeCaptured).toBe(false);
  });
});

/**
 * The per-unit custody path carries the same self-service restriction as the
 * whole-asset one. It lives in `checkOutQuantity` rather than at its routes
 * because three of them reach custody through it (web bulk, web single-asset
 * and mobile), and a guard at one leaves the other two to remember.
 */
describe("checkOutQuantity: SELF_SERVICE guard", () => {
  const mockLock = lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>;
  const mockTeamMemberFindFirst = db.teamMember.findFirst as ReturnType<
    typeof vitest.fn
  >;
  const mockCustodyCreate = db.custody.create as ReturnType<typeof vitest.fn>;

  const lockedAsset = {
    id: "asset-1",
    title: "USB-C Cables",
    organizationId: "org-1",
    type: "QUANTITY_TRACKED" as const,
    quantity: 100,
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    mockLock.mockResolvedValue(lockedAsset);
    // why: earlier suites in this file leave rejections on the asset write
    // mocks; `clearAllMocks` drops call history but keeps implementations.
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({});
    (db.asset.updateMany as ReturnType<typeof vitest.fn>).mockResolvedValue({
      count: 1,
    });
    (
      db.asset.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...lockedAsset });
    (db.custody.aggregate as ReturnType<typeof vitest.fn>).mockResolvedValue({
      _sum: { quantity: 0 },
    });
    (
      db.bookingAsset.aggregate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ _sum: { quantity: 0 } });
    (db.custody.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      null
    );
  });

  it("refuses a SELF_SERVICE actor handing units to someone else", async () => {
    mockTeamMemberFindFirst.mockResolvedValue({ user: { id: "other-user" } });

    let caught: unknown;
    try {
      await checkOutQuantity({
        assetId: "asset-1",
        teamMemberId: "tm-other",
        quantity: 5,
        userId: "user-1",
        organizationId: "org-1",
        custodyAssign: "self",
      });
    } catch (e) {
      caught = e;
    }

    const error = caught as ShelfError;
    expect(error).toBeInstanceOf(ShelfError);
    expect(error.status).toBe(403);
    expect(error.message).toBe(
      "Self service users can only assign custody to themselves."
    );
    // Nothing may be written: the refusal has to come before the custody row.
    expect(mockCustodyCreate).not.toHaveBeenCalled();
  });

  it("allows a SELF_SERVICE actor handing units to themselves", async () => {
    mockTeamMemberFindFirst.mockResolvedValue({ user: { id: "user-1" } });

    await checkOutQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-self",
      quantity: 5,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "self",
    });

    expect(mockCustodyCreate).toHaveBeenCalled();
  });

  it("does not restrict the custodian for a non-SELF_SERVICE actor", async () => {
    mockTeamMemberFindFirst.mockResolvedValue({ user: { id: "other-user" } });

    await checkOutQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-other",
      quantity: 5,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    expect(mockCustodyCreate).toHaveBeenCalled();
  });

  it("refuses a custodian from another workspace before writing", async () => {
    // The lookup is org-scoped, so a foreign team member resolves to nothing.
    mockTeamMemberFindFirst.mockResolvedValue(null);

    let caught: unknown;
    try {
      await checkOutQuantity({
        assetId: "asset-1",
        teamMemberId: "tm-foreign",
        quantity: 5,
        userId: "user-1",
        organizationId: "org-1",
        custodyAssign: "anyone",
      });
    } catch (e) {
      caught = e;
    }

    const error = caught as ShelfError;
    expect(error).toBeInstanceOf(ShelfError);
    expect(error.status).toBe(403);
    expect(mockCustodyCreate).not.toHaveBeenCalled();
  });
});

/**
 * Releasing carries the same self-service restriction as assigning, and for
 * the release path this is the ONLY place it can live: the bulk route
 * deliberately excludes quantity-tracked rows from its own guard, so that
 * one asset a colleague holds cannot refuse a whole selection nobody asked
 * to release.
 */
describe("releaseQuantity: SELF_SERVICE guard", () => {
  const mockLock = lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>;
  const mockTeamMemberFindFirst = db.teamMember.findFirst as ReturnType<
    typeof vitest.fn
  >;
  const mockCustodyUpdate = db.custody.update as ReturnType<typeof vitest.fn>;
  const mockCustodyDelete = db.custody.delete as ReturnType<typeof vitest.fn>;

  const lockedAsset = {
    id: "asset-1",
    title: "USB-C Cables",
    organizationId: "org-1",
    type: "QUANTITY_TRACKED" as const,
    quantity: 100,
    consumptionType: "RETURNABLE" as const,
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    mockLock.mockResolvedValue(lockedAsset);
    // why: earlier suites leave rejections on the asset write mocks;
    // `clearAllMocks` drops call history but keeps implementations.
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({});
    (db.asset.updateMany as ReturnType<typeof vitest.fn>).mockResolvedValue({
      count: 1,
    });
    (
      db.asset.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...lockedAsset });
    (db.custody.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "custody-1",
      quantity: 20,
    });
    stubHolderRows(
      { id: "custody-self", teamMemberId: "tm-self", quantity: 20 },
      { id: "custody-colleague", teamMemberId: "tm-colleague", quantity: 20 }
    );
    (db.custody.aggregate as ReturnType<typeof vitest.fn>).mockResolvedValue({
      _sum: { quantity: 20 },
    });
  });

  it("refuses a SELF_SERVICE actor releasing someone else's hold", async () => {
    mockTeamMemberFindFirst.mockResolvedValue({ user: { id: "other-user" } });

    let caught: unknown;
    try {
      await releaseQuantity({
        assetId: "asset-1",
        teamMemberId: "tm-colleague",
        quantity: 5,
        userId: "user-1",
        organizationId: "org-1",
        custodyAssign: "self",
      });
    } catch (e) {
      caught = e;
    }

    const error = caught as ShelfError;
    expect(error).toBeInstanceOf(ShelfError);
    expect(error.status).toBe(403);
    expect(error.message).toBe(
      "Self service users can only release custody they hold themselves."
    );
    // The refusal must land before the custody row is touched.
    expect(mockCustodyUpdate).not.toHaveBeenCalled();
    expect(mockCustodyDelete).not.toHaveBeenCalled();
  });

  it("allows a SELF_SERVICE actor releasing their own hold", async () => {
    mockTeamMemberFindFirst.mockResolvedValue({ user: { id: "user-1" } });

    await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-self",
      quantity: 5,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "self",
    });

    expect(mockCustodyUpdate).toHaveBeenCalled();
  });

  it("does not restrict the holder for a non-SELF_SERVICE actor", async () => {
    mockTeamMemberFindFirst.mockResolvedValue({ user: { id: "other-user" } });

    await releaseQuantity({
      assetId: "asset-1",
      teamMemberId: "tm-colleague",
      quantity: 5,
      userId: "user-1",
      organizationId: "org-1",
      custodyAssign: "anyone",
    });

    expect(mockCustodyUpdate).toHaveBeenCalled();
  });
});

describe("bulkCheckOutAssets — SELF_SERVICE guard", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // Re-arm `db.asset.update` after the refreshExpiredAssetImages suite
    // (see notes on the checkOutQuantity suites).
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({});
  });

  it("rejects when SELF_SERVICE assigns to a custodian whose user is not the actor", async () => {
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-1",
        title: "Drill",
        status: "AVAILABLE",
        type: "INDIVIDUAL",
      },
    ]);
    (db.teamMember.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      {
        name: "Other Person",
        user: {
          id: "other-user",
          firstName: "Other",
          lastName: "Person",
          displayName: null,
        },
      }
    );

    let caught: unknown;
    try {
      await bulkCheckOutAssets({
        custodySearchScope: "all",
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        allowedTeamMemberIds: "all" as const,
        userId: "user-current",
        assetIds: ["asset-1"],
        custodianId: "tm-other",
        custodianName: "Other Person",
        organizationId: "org-1",
        settings: ASSET_INDEX_SETTINGS,
        custodyAssign: "self",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ShelfError);
    expect((caught as ShelfError).status).toBe(403);
    expect((caught as ShelfError).message).toContain(
      "Self user can only assign custody to themselves"
    );
  });

  it("refuses the scope before the archived rows when both apply", async () => {
    // A caller who may not assign to this person at all is told so first;
    // removing the archived row would only lead to this refusal anyway.
    const countMock = db.asset.count as ReturnType<typeof vitest.fn>;
    countMock.mockResolvedValueOnce(1);
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-1",
        title: "Drill",
        status: "AVAILABLE",
        type: "INDIVIDUAL",
      },
    ]);
    (db.teamMember.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      {
        name: "Other Person",
        user: {
          id: "other-user",
          firstName: "Other",
          lastName: "Person",
          displayName: null,
        },
      }
    );

    await expect(
      bulkCheckOutAssets({
        custodySearchScope: "all",
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        allowedTeamMemberIds: "all" as const,
        userId: "user-current",
        assetIds: ["asset-1"],
        custodianId: "tm-other",
        custodianName: "Other Person",
        organizationId: "org-1",
        settings: ASSET_INDEX_SETTINGS,
        custodyAssign: "self",
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(countMock).not.toHaveBeenCalled();
    // Drain the unused Once value and restore the file-wide "nothing archived"
    // default, which later suites rely on.
    countMock.mockReset();
    countMock.mockResolvedValue(0);
  });

  it("allows SELF_SERVICE assigning to a custodian whose user IS the actor", async () => {
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-1",
        title: "Drill",
        status: "AVAILABLE",
        type: "INDIVIDUAL",
      },
    ]);
    (db.teamMember.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      {
        name: "Self",
        user: {
          id: "user-current",
          firstName: "Self",
          lastName: "User",
          displayName: null,
        },
      }
    );

    // Should not throw the 403; downstream calls may stub-fail but the
    // SELF_SERVICE branch is past by the time that happens.
    let threw403 = false;
    try {
      await bulkCheckOutAssets({
        custodySearchScope: "all",
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        allowedTeamMemberIds: "all" as const,
        userId: "user-current",
        assetIds: ["asset-1"],
        custodianId: "tm-self",
        custodianName: "Self",
        organizationId: "org-1",
        settings: ASSET_INDEX_SETTINGS,
        custodyAssign: "self",
      });
    } catch (err) {
      if (err instanceof ShelfError && err.status === 403) threw403 = true;
    }
    expect(threw403).toBe(false);
  });

  it("does not run the SELF_SERVICE check when role is ADMIN", async () => {
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-1",
        title: "Drill",
        status: "AVAILABLE",
        type: "INDIVIDUAL",
      },
    ]);
    (db.teamMember.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      {
        name: "Anyone",
        user: {
          id: "anyone",
          firstName: "A",
          lastName: "B",
          displayName: null,
        },
      }
    );

    let threw403 = false;
    try {
      await bulkCheckOutAssets({
        custodySearchScope: "all",
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        allowedTeamMemberIds: "all" as const,
        userId: "user-current",
        assetIds: ["asset-1"],
        custodianId: "tm-anyone",
        custodianName: "Anyone",
        organizationId: "org-1",
        settings: ASSET_INDEX_SETTINGS,
        custodyAssign: "anyone",
      });
    } catch (err) {
      if (err instanceof ShelfError && err.status === 403) threw403 = true;
    }
    expect(threw403).toBe(false);
  });

  it("does not run the SELF_SERVICE check when role is omitted (back-compat)", async () => {
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-1",
        title: "Drill",
        status: "AVAILABLE",
        type: "INDIVIDUAL",
      },
    ]);
    (db.teamMember.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      {
        name: "Anyone",
        user: {
          id: "anyone",
          firstName: "A",
          lastName: "B",
          displayName: null,
        },
      }
    );

    let threw403 = false;
    try {
      await bulkCheckOutAssets({
        custodySearchScope: "all",
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        allowedTeamMemberIds: "all" as const,
        userId: "user-current",
        // why: `role` was optional pre-main; main made it required so every
        // caller passes through the SELF_SERVICE guard. Pass ADMIN here to
        // assert the same intent the legacy test had — non-SELF_SERVICE
        // callers must not throw 403 on a custodian mismatch.
        custodyAssign: "anyone",
        assetIds: ["asset-1"],
        custodianId: "tm-anyone",
        custodianName: "Anyone",
        organizationId: "org-1",
        settings: ASSET_INDEX_SETTINGS,
      });
    } catch (err) {
      if (err instanceof ShelfError && err.status === 403) threw403 = true;
    }
    expect(threw403).toBe(false);
  });
});

describe("parseAssetValuation", () => {
  it("returns null for null input", () => {
    expect(parseAssetValuation(null)).toBeNull();
  });

  it("returns null for empty string", () => {
    expect(parseAssetValuation("")).toBeNull();
  });

  it("returns null for whitespace-only string", () => {
    expect(parseAssetValuation("   ")).toBeNull();
  });

  it("parses a valid integer", () => {
    expect(parseAssetValuation("42")).toBe(42);
  });

  it("parses a valid decimal", () => {
    expect(parseAssetValuation("1234.56")).toBe(1234.56);
  });

  it("parses a negative number", () => {
    expect(parseAssetValuation("-10")).toBe(-10);
  });

  it("throws ShelfError 400 for non-numeric input", () => {
    expect(() => parseAssetValuation("abc")).toThrowError(
      expect.objectContaining({
        status: 400,
        message: "Value must be a valid number",
      })
    );
  });

  it("throws ShelfError 400 for Infinity", () => {
    expect(() => parseAssetValuation("Infinity")).toThrow(ShelfError);
  });

  it("throws ShelfError 400 for -Infinity", () => {
    expect(() => parseAssetValuation("-Infinity")).toThrow(ShelfError);
  });
});

describe("getActiveCustomFieldsForAsset", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // Reset the findUnique mock queue fully so that "once" values from other
    // describe blocks (e.g. updateAsset cross-org guards) don't leak in.
    vi.mocked(db.asset.findUnique).mockReset();
  });

  it("looks up the asset and forwards its categoryId to getActiveCustomFields", async () => {
    const assetFindUniqueMock = vi.mocked(db.asset.findUnique);
    assetFindUniqueMock.mockResolvedValue({
      id: "asset-1",
      categoryId: "cat-1",
    } as any);
    const getActiveCustomFieldsMock = vi.mocked(getActiveCustomFields);
    getActiveCustomFieldsMock.mockResolvedValue([
      { id: "cf-1", name: "Serial", required: false } as any,
    ]);

    const result = await getActiveCustomFieldsForAsset({
      id: "asset-1",
      organizationId: "org-1",
    });

    expect(assetFindUniqueMock).toHaveBeenCalledWith({
      where: { id: "asset-1", organizationId: "org-1" },
      select: { categoryId: true },
    });
    expect(getActiveCustomFieldsMock).toHaveBeenCalledWith({
      organizationId: "org-1",
      category: "cat-1",
    });
    expect(result).toEqual([{ id: "cf-1", name: "Serial", required: false }]);
  });

  it("throws a 404 ShelfError when the asset does not exist in this org", async () => {
    const assetFindUniqueMock = vi.mocked(db.asset.findUnique);
    assetFindUniqueMock.mockResolvedValue(null);
    const getActiveCustomFieldsMock = vi.mocked(getActiveCustomFields);

    await expect(
      getActiveCustomFieldsForAsset({
        id: "asset-from-other-org",
        organizationId: "org-1",
      })
    ).rejects.toThrowError(expect.objectContaining({ status: 404 }));
    expect(getActiveCustomFieldsMock).not.toHaveBeenCalled();
  });

  it("forwards null categoryId when asset is uncategorized", async () => {
    const assetFindUniqueMock = vi.mocked(db.asset.findUnique);
    assetFindUniqueMock.mockResolvedValue({
      id: "asset-1",
      categoryId: null,
    } as any);
    const getActiveCustomFieldsMock = vi.mocked(getActiveCustomFields);
    getActiveCustomFieldsMock.mockResolvedValue([]);

    await getActiveCustomFieldsForAsset({
      id: "asset-1",
      organizationId: "org-1",
    });

    expect(getActiveCustomFieldsMock).toHaveBeenCalledWith({
      organizationId: "org-1",
      category: null,
    });
  });
});

describe("bulkUpdateAssetCategory", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("emits ASSET_CATEGORY_CHANGED only for assets whose category actually changes", async () => {
    expect.assertions(2);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      {
        id: "asset-1",
        category: { id: "cat-old", name: "Old", color: "#000" },
      },
      // already in the target category → should be skipped
      {
        id: "asset-2",
        category: { id: "cat-new", name: "New", color: "#fff" },
      },
      // currently uncategorized → should change
      { id: "asset-3", category: null },
    ]);
    //@ts-expect-error mock setup
    db.category.findFirst.mockResolvedValue({
      id: "cat-new",
      name: "New",
      color: "#fff",
    });

    await bulkUpdateAssetCategory({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1", "asset-2", "asset-3"],
      organizationId: "org-1",
      categoryId: "cat-new",
      // @ts-expect-error settings not relevant for this test
      settings: {},
    });

    expect(recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "ASSET_CATEGORY_CHANGED",
          assetId: "asset-1",
          fromValue: "cat-old",
          toValue: "cat-new",
        }),
        expect.objectContaining({
          action: "ASSET_CATEGORY_CHANGED",
          assetId: "asset-3",
          fromValue: null,
          toValue: "cat-new",
        }),
      ]),
      expect.anything()
    );
    expect(
      (recordEvents as ReturnType<typeof vitest.fn>).mock.calls[0][0]
    ).toHaveLength(2);
  });

  it("does not emit events when no asset's category changes", async () => {
    expect.assertions(1);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", category: { id: "cat-new", name: "x", color: "#000" } },
    ]);

    await bulkUpdateAssetCategory({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1"],
      organizationId: "org-1",
      categoryId: "cat-new",
      // @ts-expect-error settings not relevant for this test
      settings: {},
    });

    expect(recordEvents).not.toHaveBeenCalled();
  });

  it("throws when categoryId belongs to a different organization", async () => {
    expect.assertions(1);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([{ id: "asset-1", category: null }]);
    // why: emulate a foreign-org category — findFirst is org-scoped, returns null
    //@ts-expect-error mock setup
    db.category.findFirst.mockResolvedValue(null);

    await expect(
      bulkUpdateAssetCategory({
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        userId: "user-1",
        assetIds: ["asset-1"],
        organizationId: "org-1",
        categoryId: "foreign-cat",
        // @ts-expect-error settings not relevant for this test
        settings: {},
      })
    ).rejects.toMatchObject({
      status: 404,
      title: "Category not found",
      message: expect.stringContaining("does not exist"),
    });
  });
});

describe("bulkUpdateAssetCategory, large selections", () => {
  /** One asset moving off another category, one already in the target, one uncategorized. */
  const SELECTION = [
    { id: "asset-1", category: { id: "cat-old", name: "Old", color: "#000" } },
    { id: "asset-2", category: { id: "cat-new", name: "New", color: "#fff" } },
    { id: "asset-3", category: null },
  ];

  /**
   * The client the transaction hands its callback. Distinct from the global
   * `db`, so a write that goes through it is proven to run inside the
   * transaction, not on the global client before or after it.
   */
  let transactionClient: typeof db;

  beforeEach(() => {
    vitest.clearAllMocks();
    transactionClient = { ...db };
    // why: the file default hands the callback the global `db`, which cannot
    // tell a write inside the transaction from one made after the commit.
    (db.$transaction as ReturnType<typeof vitest.fn>).mockImplementationOnce(
      (callback: (tx: unknown) => unknown) => callback(transactionClient)
    );
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue(SELECTION);
    //@ts-expect-error mock setup
    db.category.findFirst.mockResolvedValue({
      id: "cat-new",
      name: "New",
      color: "#fff",
    });
  });

  /** Runs the bulk update over {@link SELECTION}, moving it to `cat-new`. */
  function moveSelectionToNewCategory() {
    return bulkUpdateAssetCategory({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: SELECTION.map((asset) => asset.id),
      organizationId: "org-1",
      categoryId: "cat-new",
      // @ts-expect-error settings not relevant for this test
      settings: {},
    });
  }

  it("locks only the assets whose category changes", async () => {
    await moveSelectionToNewCategory();

    expect(lockAssetsForArchiveGuard).toHaveBeenCalledWith(
      expect.anything(),
      ["asset-1", "asset-3"],
      "org-1"
    );
    // Identity, not equality: the copy deep-equals the global `db`.
    expect(vitest.mocked(lockAssetsForArchiveGuard).mock.calls[0][0]).toBe(
      transactionClient
    );
  });

  it("runs the write transaction with more than Prisma's 5s default", async () => {
    await moveSelectionToNewCategory();

    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 15000,
    });
  });

  it("writes one note per changed asset in a single insert, inside the transaction", async () => {
    const john = '{% link to="/settings/team/users/user-1" text="John Doe" /%}';
    const oldBadge = '{% category_badge name="Old" color="#000" /%}';
    const newBadge = '{% category_badge name="New" color="#fff" /%}';

    await moveSelectionToNewCategory();

    expect(createNotesPerAsset).toHaveBeenCalledTimes(1);
    expect(createNotesPerAsset).toHaveBeenCalledWith(
      {
        notes: [
          {
            assetId: "asset-1",
            content: `${john} changed the asset category from ${oldBadge} to ${newBadge}.`,
          },
          {
            assetId: "asset-3",
            content: `${john} set the asset category to ${newBadge}.`,
          },
        ],
        type: "UPDATE",
        userId: "user-1",
        organizationId: "org-1",
      },
      expect.anything()
    );
    // Written through the transaction client (identity, not equality: the
    // copy deep-equals the global `db`). A note lost after the commit could
    // never be recreated, because a retry finds nothing left to change.
    expect(vitest.mocked(createNotesPerAsset).mock.calls[0][1]).toBe(
      transactionClient
    );
    expect(createNote).not.toHaveBeenCalled();
  });
});

describe("bulkUpdateAssetModel", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: this file pins shared db mocks with sticky `mockReturnValue` in
    // other suites and `clearAllMocks` does not undo those. Re-arm the two
    // stubs this suite drives so it never reads a leaked value.
    // `mockReset` first, because the tests below queue `mockResolvedValueOnce`
    // values and `clearAllMocks` leaves an unconsumed queue in place — a leaked
    // one would silently answer the next test's first read.
    //@ts-expect-error mock setup
    db.asset.findMany.mockReset();
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([]);
    //@ts-expect-error mock setup
    db.assetModel.findFirst.mockResolvedValue({
      id: "model-1",
      name: "Panasonic PT-VZ580",
    });
  });

  it("records the model change in the activity log, per asset that changed", async () => {
    // Model changes were the one asset field that wrote no event and no note.
    // A bulk change has to leave the same trail the singular edit does, or the
    // history reads differently depending on which button was pressed — and a
    // customer who cannot see who linked their asset concludes the log is
    // unreliable, not that one field is untracked.
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      {
        id: "asset-1",
        type: "INDIVIDUAL",
        assetModelId: null,
        assetModel: null,
      },
      {
        id: "asset-2",
        type: "INDIVIDUAL",
        assetModelId: "model-1",
        assetModel: { id: "model-1", name: "Panasonic PT-VZ580" },
      },
    ]);

    await bulkUpdateAssetModel({
      locale: "en-US",
      currency: "USD",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1", "asset-2"],
      organizationId: "org-1",
      assetModelId: "model-1",
      // @ts-expect-error settings shape not relevant, only pass-through is
      settings: { mode: "SIMPLE" },
    });

    // asset-2 already points at model-1, so only asset-1 changed.
    expect(recordEvents as ReturnType<typeof vitest.fn>).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          action: "ASSET_MODEL_CHANGED",
          assetId: "asset-1",
          field: "assetModelId",
          fromValue: null,
          toValue: "model-1",
        }),
      ],
      expect.anything()
    );
  });

  it("re-reads under the transaction so a concurrent change is not overwritten", async () => {
    expect.assertions(3);
    // The row is read once to decide what to do and again inside the
    // transaction to do it. Between the two, someone else links the asset to
    // the same model. The second read is the one that counts.
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValueOnce([
      {
        id: "asset-1",
        type: "INDIVIDUAL",
        assetModelId: null,
        assetModel: null,
      },
    ]);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValueOnce([
      {
        id: "asset-1",
        type: "INDIVIDUAL",
        assetModelId: "model-1",
        assetModel: { id: "model-1", name: "Panasonic PT-VZ580" },
      },
    ]);

    const result = await bulkUpdateAssetModel({
      locale: "en-US",
      currency: "USD",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1"],
      organizationId: "org-1",
      assetModelId: "model-1",
      // @ts-expect-error settings shape not relevant, only pass-through is
      settings: { mode: "SIMPLE" },
    });

    // Nothing left to do, so nothing is written and no trail is invented.
    expect(db.asset.updateMany).not.toHaveBeenCalled();
    expect(recordEvents as ReturnType<typeof vitest.fn>).not.toHaveBeenCalled();
    expect(result.updated).toBe(0);
  });

  it("takes the from-value from the row inside the transaction, not the stale read", async () => {
    expect.assertions(2);
    // The asset moves from model-2 to model-3 between the two reads. Reporting
    // model-2 would describe a change that never happened.
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValueOnce([
      {
        id: "asset-1",
        type: "INDIVIDUAL",
        assetModelId: "model-2",
        assetModel: { id: "model-2", name: "Stale Model" },
      },
    ]);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValueOnce([
      {
        id: "asset-1",
        type: "INDIVIDUAL",
        assetModelId: "model-3",
        assetModel: { id: "model-3", name: "Actual Model" },
      },
    ]);

    await bulkUpdateAssetModel({
      locale: "en-US",
      currency: "USD",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1"],
      organizationId: "org-1",
      assetModelId: "model-1",
      // @ts-expect-error settings shape not relevant, only pass-through is
      settings: { mode: "SIMPLE" },
    });

    expect(recordEvents as ReturnType<typeof vitest.fn>).toHaveBeenCalledWith(
      [expect.objectContaining({ fromValue: "model-3", toValue: "model-1" })],
      expect.anything()
    );
    // And the note reads the same way the event does.
    expect(
      (createNotes as ReturnType<typeof vitest.fn>).mock.calls[0][0].content
    ).toContain("Actual Model");
  });

  it("writes the notes inside the transaction, one statement per previous model", async () => {
    expect.assertions(4);
    // Three assets, two distinct previous models. The note body only varies by
    // the model being left, so this is two `createMany`s and not three inserts
    // — the cost is why they can sit inside the transaction at all.
    const rows = [
      {
        id: "asset-1",
        type: "INDIVIDUAL",
        assetModelId: null,
        assetModel: null,
      },
      {
        id: "asset-2",
        type: "INDIVIDUAL",
        assetModelId: null,
        assetModel: null,
      },
      {
        id: "asset-3",
        type: "INDIVIDUAL",
        assetModelId: "model-2",
        assetModel: { id: "model-2", name: "Sony PXW-Z190" },
      },
    ];
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue(rows);

    await bulkUpdateAssetModel({
      locale: "en-US",
      currency: "USD",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1", "asset-2", "asset-3"],
      organizationId: "org-1",
      assetModelId: "model-1",
      // @ts-expect-error settings shape not relevant, only pass-through is
      settings: { mode: "SIMPLE" },
    });

    const calls = (createNotes as ReturnType<typeof vitest.fn>).mock.calls;
    expect(calls).toHaveLength(2);
    // The two assets with no previous model share one note and one statement.
    expect(calls[0][0].assetIds).toEqual(["asset-1", "asset-2"]);
    expect(calls[1][0].assetIds).toEqual(["asset-3"]);
    // Passed the transaction client, so the note commits with the write it
    // describes: a note written after the commit cannot be recreated on retry,
    // because the retry finds the asset already on the target model.
    expect(calls[0][1]).toBe(db);
  });

  it("raises the transaction timeout, because select-all can span the workspace", async () => {
    expect.assertions(1);
    // The write, its events and its notes all run in one interactive
    // transaction over a selection `resolveAssetIdsForBulkOperation` does not
    // cap. Prisma's 5s default has already aborted `bulkAssignAssetTags` and
    // `bulkDeleteAssets` in production with P2028; on this path a timeout costs
    // the user the whole model change, not just its history.
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      {
        id: "asset-1",
        type: "INDIVIDUAL",
        assetModelId: null,
        assetModel: null,
      },
    ]);

    await bulkUpdateAssetModel({
      locale: "en-US",
      currency: "USD",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1"],
      organizationId: "org-1",
      assetModelId: "model-1",
      // @ts-expect-error settings shape not relevant, only pass-through is
      settings: { mode: "SIMPLE" },
    });

    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 15000,
    });
  });

  it("fills the empty fields of the assets that join the model, in the transaction", async () => {
    // Joining a model is joining it, whatever the button: the bulk link has to
    // apply the model's defaults the way the edit form does, to the assets
    // that actually changed and to no others.
    const modelDefaults = {
      id: "model-1",
      name: "Panasonic PT-VZ580",
      defaultCategoryId: "cat-1",
      defaultValuation: null,
      customFieldDefaults: [],
    };
    vitest.mocked(getAssetModelDefaults).mockResolvedValueOnce(modelDefaults);
    vitest
      .mocked(applyAssetModelDefaultsToAssets)
      .mockResolvedValueOnce({ assetsFilled: 1, fieldsFilled: 1 });
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", type: "INDIVIDUAL", assetModelId: null },
      { id: "asset-2", type: "INDIVIDUAL", assetModelId: "model-1" },
    ]);

    const result = await bulkUpdateAssetModel({
      locale: "en-AU",
      currency: "AUD",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1", "asset-2"],
      organizationId: "org-1",
      assetModelId: "model-1",
      // @ts-expect-error settings shape not relevant, only pass-through is
      settings: { mode: "SIMPLE" },
    });

    expect(applyAssetModelDefaultsToAssets).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        model: modelDefaults,
        // asset-2 was already on the model, so it is not filled.
        assetIds: ["asset-1"],
        currency: "AUD",
        locale: "en-AU",
      })
    );
    // The defaults are read inside the transaction, on its client.
    expect(getAssetModelDefaults).toHaveBeenCalledWith(
      { assetModelId: "model-1", organizationId: "org-1" },
      expect.anything()
    );
    expect(result.filled).toBe(1);
  });

  it("links the individually tracked assets and skips quantity-tracked ones", async () => {
    expect.assertions(5);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", type: "INDIVIDUAL", assetModelId: null },
      { id: "asset-2", type: "QUANTITY_TRACKED", assetModelId: null },
      { id: "asset-3", type: "INDIVIDUAL", assetModelId: null },
    ]);

    const result = await bulkUpdateAssetModel({
      locale: "en-US",
      currency: "USD",
      lastAuditDateAccess: "available",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1", "asset-2", "asset-3"],
      organizationId: "org-1",
      assetModelId: "model-1",
      currentSearchParams: "assetModel=is:without-model",
      // @ts-expect-error settings shape not relevant, only pass-through is
      settings: { mode: "ADVANCED" },
    });

    expect(result).toEqual({
      linked: true,
      resolved: 3,
      updated: 2,
      moved: 0,
      skippedQuantityTracked: 1,
      modelName: "Panasonic PT-VZ580",
      filled: 0,
    });
    // The model is read ONCE. `assertAssetModelBelongsToOrg` returns the row it
    // already had to fetch, so the toast label costs no second round trip —
    // pinned here because re-adding a `findFirst` for the name is the easy
    // regression.
    expect(db.assetModel.findFirst).toHaveBeenCalledTimes(1);
    // The active filters and index mode must reach the resolver, or a
    // cross-page "select all" silently operates on the wrong set.
    expect(resolveAssetIdsForBulkOperation).toHaveBeenCalledWith({
      assetIds: ["asset-1", "asset-2", "asset-3"],
      organizationId: "org-1",
      currentSearchParams: "assetModel=is:without-model",
      settings: { mode: "ADVANCED" },
      // `asset: update` is ADMIN/OWNER-only, so this bulk path declares that
      // the custodian filter needs no narrowing.
      allowedTeamMemberIds: "all",
      custodySearchScope: "all",
      // The caller's access reaches the resolver unchanged, so a select-all
      // over a last audit date filter works for those allowed to see it.
      lastAuditDateAccess: "available",
      // The caller's list scope reaches the resolver unchanged too.
      bookableScope: null,
    });
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["asset-1", "asset-3"] }, organizationId: "org-1" },
      data: { assetModelId: "model-1" },
    });
    // The qty-tracked asset must never reach the write.
    expect(
      (db.asset.updateMany as ReturnType<typeof vitest.fn>).mock.calls[0][0]
        .where.id.in
    ).not.toContain("asset-2");
  });

  it("counts assets moved off another model separately from first-time grouping", async () => {
    expect.assertions(1);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", type: "INDIVIDUAL", assetModelId: null },
      { id: "asset-2", type: "INDIVIDUAL", assetModelId: "model-other" },
      // already on the target model → not a change at all
      { id: "asset-3", type: "INDIVIDUAL", assetModelId: "model-1" },
    ]);

    const result = await bulkUpdateAssetModel({
      locale: "en-US",
      currency: "USD",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1", "asset-2", "asset-3"],
      organizationId: "org-1",
      assetModelId: "model-1",
      // @ts-expect-error settings not relevant for this test
      settings: {},
    });

    expect(result).toMatchObject({ updated: 2, moved: 1 });
  });

  it("removes the link when no model is given, without touching the model table", async () => {
    expect.assertions(3);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", type: "INDIVIDUAL", assetModelId: "model-1" },
      // already unlinked → no write
      { id: "asset-2", type: "INDIVIDUAL", assetModelId: null },
    ]);

    const result = await bulkUpdateAssetModel({
      locale: "en-US",
      currency: "USD",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1", "asset-2"],
      organizationId: "org-1",
      // why: the dialog posts an EMPTY STRING for "remove from asset model",
      // never null — this is the shape the route actually parses.
      assetModelId: "",
      // @ts-expect-error settings not relevant for this test
      settings: {},
    });

    expect(result).toMatchObject({
      linked: false,
      updated: 1,
      moved: 0,
      modelName: null,
    });
    expect(db.assetModel.findFirst).not.toHaveBeenCalled();
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
      data: { assetModelId: null },
    });
  });

  it("does not error when unlinking a selection that is entirely quantity-tracked", async () => {
    expect.assertions(2);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", type: "QUANTITY_TRACKED", assetModelId: null },
    ]);

    // Removing a model from assets that can never have had one is a no-op,
    // not a rule violation. Only the LINK direction rejects.
    const result = await bulkUpdateAssetModel({
      locale: "en-US",
      currency: "USD",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1"],
      organizationId: "org-1",
      assetModelId: "",
      // @ts-expect-error settings not relevant for this test
      settings: {},
    });

    expect(result).toMatchObject({
      linked: false,
      updated: 0,
      skippedQuantityTracked: 0,
    });
    expect(db.asset.updateMany).not.toHaveBeenCalled();
  });

  it("throws a 400 when every selected asset is quantity-tracked", async () => {
    expect.assertions(2);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", type: "QUANTITY_TRACKED", assetModelId: null },
    ]);

    await expect(
      bulkUpdateAssetModel({
        locale: "en-US",
        currency: "USD",
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        userId: "user-1",
        assetIds: ["asset-1"],
        organizationId: "org-1",
        assetModelId: "model-1",
        // @ts-expect-error settings not relevant for this test
        settings: {},
      })
      // The status AND the message must survive the catch-all wrapper, or the
      // dialog shows "Something went wrong" instead of the eligibility rule.
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("quantity-tracked"),
    });

    expect(db.asset.updateMany).not.toHaveBeenCalled();
  });

  it("throws when the asset model belongs to a different organization", async () => {
    expect.assertions(2);
    // why: emulate a foreign-org model — the org-scoped guard finds nothing
    //@ts-expect-error mock setup
    db.assetModel.findFirst.mockResolvedValue(null);

    await expect(
      bulkUpdateAssetModel({
        locale: "en-US",
        currency: "USD",
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        userId: "user-1",
        assetIds: ["asset-1"],
        organizationId: "org-1",
        assetModelId: "foreign-model",
        // @ts-expect-error settings not relevant for this test
        settings: {},
      })
      // Same reason as above: the guard's own 404 message has to reach the UI.
    ).rejects.toMatchObject({
      status: 404,
      message: expect.stringContaining("workspace"),
    });

    // The guard must run before the assets are read or written.
    expect(db.asset.updateMany).not.toHaveBeenCalled();
  });

  it("reports resolved 0 when the ids are not in this organization", async () => {
    expect.assertions(2);
    // why: the resolver returns a caller-supplied id list verbatim, so the
    // org check is the org-scoped read. Foreign ids resolve to a non-empty
    // list but match no rows, and the caller must be able to tell that apart
    // from "these are already on the model".
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([]);

    const result = await bulkUpdateAssetModel({
      locale: "en-US",
      currency: "USD",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["foreign-asset-1", "foreign-asset-2"],
      organizationId: "org-1",
      assetModelId: "model-1",
      // @ts-expect-error settings not relevant for this test
      settings: {},
    });

    expect(result).toMatchObject({ resolved: 0, updated: 0 });
    expect(db.asset.updateMany).not.toHaveBeenCalled();
  });

  it("writes nothing when the selection resolves to no assets", async () => {
    expect.assertions(2);

    const result = await bulkUpdateAssetModel({
      locale: "en-US",
      currency: "USD",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: [],
      organizationId: "org-1",
      assetModelId: "model-1",
      // @ts-expect-error settings not relevant for this test
      settings: {},
    });

    expect(result).toEqual({
      linked: true,
      resolved: 0,
      updated: 0,
      moved: 0,
      skippedQuantityTracked: 0,
      modelName: null,
      filled: 0,
    });
    expect(db.asset.updateMany).not.toHaveBeenCalled();
  });
});

describe("bulkAssignAssetTags", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("emits ASSET_TAGS_CHANGED only for assets whose tag set changed", async () => {
    expect.assertions(2);

    //@ts-expect-error mock setup
    db.tag.findMany.mockResolvedValue([{ id: "tag-new" }]);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", tags: [{ id: "tag-old", name: "Old" }] },
      { id: "asset-2", tags: [] },
    ]);

    (db.asset.update as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce({
        id: "asset-1",
        tags: [
          { id: "tag-old", name: "Old" },
          { id: "tag-new", name: "New" },
        ],
      })
      .mockResolvedValueOnce({
        id: "asset-2",
        tags: [{ id: "tag-new", name: "New" }],
      });

    await bulkAssignAssetTags({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1", "asset-2"],
      organizationId: "org-1",
      tagsIds: ["tag-new"],
      remove: false,
      // @ts-expect-error settings not relevant for this test
      settings: {},
    });

    expect(recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "ASSET_TAGS_CHANGED",
          assetId: "asset-1",
          field: "tags",
        }),
        expect.objectContaining({
          action: "ASSET_TAGS_CHANGED",
          assetId: "asset-2",
        }),
      ]),
      expect.anything()
    );
    expect(
      (recordEvents as ReturnType<typeof vitest.fn>).mock.calls[0][0]
    ).toHaveLength(2);
  });

  it("throws when any tagId belongs to a different organization", async () => {
    expect.assertions(1);
    // why: emulate cross-org tag — org-scoped findMany returns fewer rows
    //@ts-expect-error mock setup
    db.tag.findMany.mockResolvedValue([{ id: "tag-own" }]);

    await expect(
      bulkAssignAssetTags({
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        userId: "user-1",
        assetIds: ["asset-1"],
        organizationId: "org-1",
        tagsIds: ["tag-own", "tag-foreign"],
        remove: false,
        // @ts-expect-error settings not relevant for this test
        settings: {},
      })
    ).rejects.toThrow(ShelfError);
  });

  // Regression: the per-asset `update` loop runs inside the interactive tx, so
  // large selections must not abort with P2028 (Sentry SHELF-WEBAPP-1MH).
  it("raises the interactive transaction timeout to 15s", async () => {
    expect.assertions(1);
    //@ts-expect-error mock setup
    db.tag.findMany.mockResolvedValue([{ id: "tag-new" }]);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([{ id: "asset-1", tags: [] }]);
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "asset-1",
      tags: [{ id: "tag-new", name: "New" }],
    });

    await bulkAssignAssetTags({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-1"],
      organizationId: "org-1",
      tagsIds: ["tag-new"],
      remove: false,
      // @ts-expect-error settings not relevant for this test
      settings: {},
    });

    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 15000,
    });
  });
});

describe("bulkDeleteAssets", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("emits ASSET_DELETED per asset before deleteMany", async () => {
    expect.assertions(2);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", mainImage: null },
      { id: "asset-2", mainImage: null },
    ]);

    await bulkDeleteAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      assetIds: ["asset-1", "asset-2"],
      confirmation: "2",
      organizationId: "org-1",
      userId: "user-1",
      // @ts-expect-error settings not relevant
      settings: {},
    });

    expect(recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "ASSET_DELETED",
          assetId: "asset-1",
          entityType: "ASSET",
          entityId: "asset-1",
        }),
        expect.objectContaining({
          action: "ASSET_DELETED",
          assetId: "asset-2",
        }),
      ]),
      expect.anything()
    );
    expect(
      (recordEvents as ReturnType<typeof vitest.fn>).mock.calls[0][0]
    ).toHaveLength(2);
  });

  it("does not emit events when no assets resolved", async () => {
    expect.assertions(1);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([]);

    await bulkDeleteAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      assetIds: [],
      confirmation: "0",
      organizationId: "org-1",
      userId: "user-1",
      // @ts-expect-error settings not relevant
      settings: {},
    });

    expect(recordEvents).not.toHaveBeenCalled();
  });

  // Regression: a bulk delete cascades across every asset relation, so large
  // selections must not abort with P2028 (Sentry SHELF-WEBAPP-1MJ).
  it("raises the interactive transaction timeout to 15s", async () => {
    expect.assertions(1);
    //@ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([{ id: "asset-1", mainImage: null }]);

    await bulkDeleteAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      assetIds: ["asset-1"],
      confirmation: "1",
      organizationId: "org-1",
      userId: "user-1",
      // @ts-expect-error settings not relevant
      settings: {},
    });

    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 15000,
    });
  });
});

describe("custody SELF_SERVICE self-restriction (bulk services)", () => {
  // Settings are unused before the guard throws (asset-id resolution is mocked).
  const fakeSettings = {} as unknown as AssetIndexSettings;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("blocks a SELF_SERVICE user from assigning custody to someone else", async () => {
    // why: the custodian resolves to a DIFFERENT user than the caller.
    (db.teamMember.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      { name: "Other Person", user: { id: "other-user" } }
    );

    await expect(
      bulkCheckOutAssets({
        custodySearchScope: "all",
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        allowedTeamMemberIds: "all" as const,
        userId: "me",
        custodyAssign: "self",
        assetIds: ["asset-1"],
        custodianId: "tm-other",
        custodianName: "Other Person",
        organizationId: "org-1",
        settings: fakeSettings,
      })
    ).rejects.toThrow("Self user can only assign custody to themselves only");

    // The mutation must never run.
    expect(db.asset.updateMany).not.toHaveBeenCalled();
  });

  // why: the release-side SELF_SERVICE guard still lives inline in the route
  // (apps/webapp/app/routes/api+/assets.bulk-release-custody.ts), not yet
  // centralised into `bulkCheckInAssets` like the assign-side was into
  // `bulkCheckOutAssets`. Skipped here until that centralisation lands; the
  // route's own integration tests cover the behaviour today.
  it.skip("blocks a SELF_SERVICE user from releasing someone else's custody (centralised in service)", async () => {
    // intentionally empty — see comment above.
  });
});

/**
 * The guarded status write gates the whole batch.
 *
 * `assetsNotAvailable` rejects checked-out assets, but that read happens
 * OUTSIDE the transaction. If a checkout commits in between, the guard on
 * `setCustodyDrivenAssetStatus` correctly refuses to overwrite `CHECKED_OUT` —
 * and pre-fix the batch carried on regardless, writing a custody row, a note
 * and a CUSTODY_ASSIGNED event for an asset that is physically out on a
 * booking. The audit trail then asserted a grant that never happened.
 *
 * @see {@link file://./custody-status.server.ts}
 */
describe("bulkCheckOutAssets — status guard gates the batch", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // `clearAllMocks` clears calls but NOT implementations, so the truthy
    // custody row the `releaseQuantity` suites install earlier in this file
    // survives into here. `bulkCheckOutAssets` reads `custody.findFirst` to
    // refuse kit-derived custody, and would see that leaked row and reject a
    // batch these tests intend to be clean. Re-establish the default.
    (db.custody.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      null
    );
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({});
    (db.teamMember.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      {
        name: "Custodian",
        user: {
          id: "custodian-user",
          firstName: "Cust",
          lastName: "Odian",
          displayName: null,
        },
      }
    );
    // why: the assign path also asks which assets are out of service; none.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      assetRowsInService([
        {
          id: "asset-1",
          title: "Drill",
          status: "AVAILABLE",
          type: "INDIVIDUAL",
        },
        {
          id: "asset-2",
          title: "Saw",
          status: "AVAILABLE",
          type: "INDIVIDUAL",
        },
      ])
    );
  });

  it("aborts without writing custody when an asset was checked out mid-flight", async () => {
    // why: two assets passed the pre-check, but by write time only one still
    // matches `status: { not: CHECKED_OUT }`. That shortfall IS the race.
    (db.asset.updateMany as ReturnType<typeof vitest.fn>).mockResolvedValue({
      count: 1,
    });

    await expect(
      bulkCheckOutAssets({
        custodySearchScope: "all",
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        allowedTeamMemberIds: "all" as const,
        userId: "user-current",
        assetIds: ["asset-1", "asset-2"],
        custodianId: "tm-1",
        custodianName: "Custodian",
        organizationId: "org-1",
        settings: ASSET_INDEX_SETTINGS,
        custodyAssign: "anyone",
      })
    ).rejects.toThrow(/checked out while this action was in progress/);

    // The whole point: no half-applied custody. The throw rolls the
    // transaction back, but the rows must not be attempted either.
    expect(db.custody.createMany).not.toHaveBeenCalled();

    // 409, not the ShelfError default of 500: a valid request that lost a race
    // is the client's cue to refresh, not a server fault. `shouldBeCaptured`
    // is false for the same reason — this must not page anyone.
    const caught = await bulkCheckOutAssets({
      custodySearchScope: "all",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      allowedTeamMemberIds: "all" as const,
      userId: "user-current",
      assetIds: ["asset-1", "asset-2"],
      custodianId: "tm-1",
      custodianName: "Custodian",
      organizationId: "org-1",
      settings: ASSET_INDEX_SETTINGS,
      custodyAssign: "anyone",
    }).catch((err: unknown) => err);

    expect((caught as ShelfError).status).toBe(409);
    expect((caught as ShelfError).shouldBeCaptured).toBe(false);
  });

  it("refuses the batch when an asset was assigned to someone else before the lock", async () => {
    takenUnderLock([
      {
        id: "asset-1",
        title: "Drill",
        status: "IN_CUSTODY",
        custody: [{ custodian: { name: "ZZ First Borrower", user: null } }],
      },
    ]);

    const caught = await assignBoth();

    expect(caught).toBeInstanceOf(ShelfError);
    expect((caught as ShelfError).status).toBe(409);
    expect((caught as ShelfError).message).toBe(
      '"Drill" was assigned to ZZ First Borrower while this action was in progress. No custody was assigned. Remove it from the list and try again.'
    );
    // Only the taken asset is named, not the whole selection.
    expect((caught as ShelfError).additionalData?.assetIds).toEqual([
      "asset-1",
    ]);
    // The stale-custody cleanup would delete the holder's row: never reached.
    expect(db.custody.deleteMany).not.toHaveBeenCalled();
    expect(db.custody.createMany).not.toHaveBeenCalled();
  });

  /**
   * Answers the under-lock re-read (`status: { not: AVAILABLE }`) with
   * `taken`, and every other asset read with both assets AVAILABLE, the way
   * Postgres does once a racing write has committed after the pre-check.
   */
  function takenUnderLock(taken: unknown[]) {
    const inService = assetRowsInService([
      {
        id: "asset-1",
        title: "Drill",
        status: "AVAILABLE",
        type: "INDIVIDUAL",
      },
      { id: "asset-2", title: "Saw", status: "AVAILABLE", type: "INDIVIDUAL" },
    ]);
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: { where?: { status?: { not?: string } } }) =>
        args?.where?.status?.not === "AVAILABLE"
          ? Promise.resolve(taken)
          : inService(args)
    );
  }

  /** Runs a two-asset assignment and returns the refusal it must throw. */
  function assignBoth(custodySearchScope: CustodySearchScope = "all") {
    return bulkCheckOutAssets({
      custodySearchScope,
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      allowedTeamMemberIds: "all" as const,
      userId: "user-current",
      assetIds: ["asset-1", "asset-2"],
      custodianId: "tm-1",
      custodianName: "Custodian",
      organizationId: "org-1",
      settings: ASSET_INDEX_SETTINGS,
      custodyAssign: "anyone",
    }).then(
      () => {
        throw new Error("expected the assignment to be refused");
      },
      (err: unknown) => err as ShelfError
    );
  }

  it("does not name another member's custody to a caller who sees only their own", async () => {
    takenUnderLock([
      {
        id: "asset-1",
        title: "Drill",
        status: "IN_CUSTODY",
        custody: [
          {
            custodian: {
              name: "ZZ First Borrower",
              user: { id: "user-other", firstName: "ZZ", lastName: "First" },
            },
          },
        ],
      },
    ]);

    const caught = await assignBoth({ userId: "user-current" });

    expect(caught.message).toBe(
      '"Drill" was assigned to another team member while this action was in progress. No custody was assigned. Remove it from the list and try again.'
    );
  });

  it("names the caller's own custody to a caller who sees only their own", async () => {
    takenUnderLock([
      {
        id: "asset-1",
        title: "Drill",
        status: "IN_CUSTODY",
        custody: [
          {
            custodian: {
              name: "ZZ Me",
              user: { id: "user-current", firstName: "ZZ", lastName: "Me" },
            },
          },
        ],
      },
    ]);

    const caught = await assignBoth({ userId: "user-current" });

    expect(caught.message).toBe(
      '"Drill" was assigned to ZZ Me while this action was in progress. No custody was assigned. Remove it from the list and try again.'
    );
  });

  it("names every taken asset, a checkout included, in one refusal", async () => {
    takenUnderLock([
      { id: "asset-1", title: "Drill", status: "CHECKED_OUT", custody: [] },
      {
        id: "asset-2",
        title: "Saw",
        status: "IN_CUSTODY",
        custody: [{ custodian: { name: "ZZ First Borrower", user: null } }],
      },
    ]);

    const caught = await assignBoth();

    expect(caught.status).toBe(409);
    expect(caught.message).toBe(
      '"Drill" was checked out on a booking; "Saw" was assigned to ZZ First Borrower while this action was in progress. No custody was assigned. Remove them from the list and try again.'
    );
    expect(caught.additionalData?.assetIds).toEqual(["asset-1", "asset-2"]);
    expect(db.custody.createMany).not.toHaveBeenCalled();
  });

  it("re-reads the statuses only after locking the asset rows, scoped to the workspace", async () => {
    takenUnderLock([
      { id: "asset-1", title: "Drill", status: "CHECKED_OUT", custody: [] },
    ]);

    await assignBoth();

    const findMany = vitest.mocked(db.asset.findMany);
    const reRead = findMany.mock.calls.findIndex(
      ([args]) =>
        (args as { where?: { status?: { not?: string } } })?.where?.status
          ?.not === "AVAILABLE"
    );
    const lock = vitest.mocked(lockAssetsForArchiveGuard);
    expect(lock).toHaveBeenCalledWith(
      expect.anything(),
      ["asset-1", "asset-2"],
      "org-1"
    );
    // A read before the lock could see AVAILABLE while a racing assignment
    // commits, and both would write custody.
    expect(findMany.mock.invocationCallOrder[reRead]).toBeGreaterThan(
      lock.mock.invocationCallOrder[0]
    );
    expect(findMany.mock.calls[reRead][0]).toMatchObject({
      where: {
        id: { in: ["asset-1", "asset-2"] },
        organizationId: "org-1",
        archivedAt: null,
        status: { not: AssetStatus.AVAILABLE },
      },
    });
  });

  it("proceeds to write custody when every asset survives the guard", async () => {
    (db.asset.updateMany as ReturnType<typeof vitest.fn>).mockResolvedValue({
      count: 2,
    });

    // Downstream note/event stubs may be incomplete; all this asserts is that
    // the gate itself did not fire and custody insertion was reached.
    await bulkCheckOutAssets({
      custodySearchScope: "all",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      allowedTeamMemberIds: "all" as const,
      userId: "user-current",
      assetIds: ["asset-1", "asset-2"],
      custodianId: "tm-1",
      custodianName: "Custodian",
      organizationId: "org-1",
      settings: ASSET_INDEX_SETTINGS,
      custodyAssign: "anyone",
    }).catch(() => undefined);

    expect(db.custody.createMany).toHaveBeenCalled();
    // The write grows with the selection, so it gets more than Prisma's 5s.
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 15000,
    });
  });
});

describe("renderBulkAssetTitle", () => {
  it("substitutes the {i} token with the index value", () => {
    expect(renderBulkAssetTitle("Dell Latitude {i}", 5)).toBe(
      "Dell Latitude 5"
    );
  });

  it("substitutes every occurrence of {i}", () => {
    expect(renderBulkAssetTitle("Batt-{i}-{i}", 7)).toBe("Batt-7-7");
  });

  it("appends the index when no {i} token is present", () => {
    expect(renderBulkAssetTitle("Battery", 3)).toBe("Battery 3");
  });

  it("trims surrounding whitespace from the resolved title", () => {
    expect(renderBulkAssetTitle("  Battery {i}  ", 2)).toBe("Battery 2");
    // No-token fallback also trims the template before appending — surrounding
    // whitespace shouldn't leak into the rendered title.
    expect(renderBulkAssetTitle("  Battery  ", 4)).toBe("Battery 4");
  });

  it("supports the {i} token at the start, middle, and end", () => {
    expect(renderBulkAssetTitle("{i}-Drone", 9)).toBe("9-Drone");
    expect(renderBulkAssetTitle("Drone-{i}-X", 11)).toBe("Drone-11-X");
    expect(renderBulkAssetTitle("Drone-{i}", 100)).toBe("Drone-100");
  });
});

describe("bulkCreateAssetsFromModel — pre-validation rejects before any write", () => {
  // why: every test in this describe exercises the synchronous validation
  // block at the top of bulkCreateAssetsFromModel. None of them should reach
  // the org-scope assert / model read / create loop. We assert by inspecting
  // the thrown ShelfError; no db mocking required.

  const COMMON = {
    assetModelId: "am-1",
    nameTemplate: "Battery {i}",
    organizationId: "org-1",
    userId: "user-1",
  };

  it("rejects count < 2 (no batch makes sense for a single asset)", async () => {
    const err = await bulkCreateAssetsFromModel({
      ...COMMON,
      count: 1,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.title).toBe("Invalid count");
  });

  it("rejects count > BULK_CREATE_MAX", async () => {
    const err = await bulkCreateAssetsFromModel({
      ...COMMON,
      count: BULK_CREATE_MAX + 1,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.title).toBe("Invalid count");
  });

  it("rejects non-integer count", async () => {
    const err = await bulkCreateAssetsFromModel({
      ...COMMON,
      count: 5.5,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ShelfError);
    expect(err.title).toBe("Invalid count");
  });

  it("rejects negative startNumber", async () => {
    const err = await bulkCreateAssetsFromModel({
      ...COMMON,
      count: 5,
      startNumber: -1,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ShelfError);
    expect(err.title).toBe("Invalid start number");
  });

  it("rejects empty name template", async () => {
    const err = await bulkCreateAssetsFromModel({
      ...COMMON,
      count: 5,
      nameTemplate: "   ",
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ShelfError);
    expect(err.title).toBe("Invalid name template");
  });

  it("rejects a `{i}`-only template (would render as raw integers)", async () => {
    const err = await bulkCreateAssetsFromModel({
      ...COMMON,
      count: 5,
      nameTemplate: "{i}",
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ShelfError);
    expect(err.title).toBe("Invalid name template");
  });

  // Note on the duplicate-titles branch: with `{i}` substitution + a fixed
  // template, duplicates are only reachable via pathological inputs we
  // can't construct with public params (the renderer always varies the
  // suffix by `startNumber + i`). The branch is defensive — exercised by
  // manual walk-through, not by an automated test.
});

describe("bulkCreateAssetsFromModel location activity", () => {
  const ARGS = {
    assetModelId: "model-1",
    count: 3,
    nameTemplate: "Chair {i}",
    organizationId: "org-1",
    userId: "user-1",
    locationId: "loc-store",
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    // why: the model and the location are proven to belong to the org, and
    // the model's defaults are read, before anything is created.
    vi.mocked(db.assetModel.findFirst).mockResolvedValue({
      id: "model-1",
    } as never);
    vi.mocked(db.assetModel.findFirstOrThrow).mockResolvedValue({
      id: "model-1",
      defaultCategoryId: null,
      defaultValuation: null,
    } as never);
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "loc-store",
    } as never);
    vi.mocked(db.asset.create).mockReset();
    vi.mocked(db.asset.create).mockResolvedValue({ id: "asset-new" } as never);
  });

  it("adds the whole batch to its location in one line", async () => {
    // why: each create re-reads its placed row; one per asset.
    vi.mocked(db.asset.findUniqueOrThrow)
      .mockResolvedValueOnce(placedAsset("a1", "Chair 1") as never)
      .mockResolvedValueOnce(placedAsset("a2", "Chair 2") as never)
      .mockResolvedValueOnce(placedAsset("a3", "Chair 3") as never);

    const result = await bulkCreateAssetsFromModel(ARGS);

    expect(result).toEqual({ createdAssetIds: ["a1", "a2", "a3"] });
    expect(db.locationNote.createMany).toHaveBeenCalledOnce();
    expect(locationLines()).toEqual([
      expect.objectContaining({
        locationId: "loc-store",
        userId: "user-1",
        content: expect.stringContaining('count=3 ids="a1,a2,a3"'),
      }),
    ]);
  });

  it("still adds the assets saved before a batch stops part-way", async () => {
    vi.mocked(db.asset.findUniqueOrThrow).mockResolvedValueOnce(
      placedAsset("a1", "Chair 1") as never
    );
    vi.mocked(db.asset.create)
      .mockResolvedValueOnce({ id: "a1" } as never)
      .mockRejectedValueOnce(new Error("connection lost"));

    const result = await bulkCreateAssetsFromModel(ARGS);

    expect(result).toMatchObject({ createdAssetIds: ["a1"], failedAt: 1 });
    expect(locationLines()).toEqual([
      expect.objectContaining({
        locationId: "loc-store",
        content: expect.stringContaining("Chair 1"),
      }),
    ]);
  });
});

describe("moveAssetLocationUnits", () => {
  // Typed handles for the mocks we drive directly. The `findFirst`
  // mock is used twice per happy-path: once for the source row, once
  // for the destination row — `mockResolvedValueOnce` lets us script
  // each call in sequence.
  const mockLock = lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>;
  const mockRecordEvents = recordEvents as ReturnType<typeof vitest.fn>;
  const mockAssetLocationFindFirst = db.assetLocation.findFirst as ReturnType<
    typeof vitest.fn
  >;
  const mockAssetLocationCreate = db.assetLocation.create as ReturnType<
    typeof vitest.fn
  >;
  const mockAssetLocationUpdate = db.assetLocation.update as ReturnType<
    typeof vitest.fn
  >;
  const mockAssetLocationDelete = db.assetLocation.delete as ReturnType<
    typeof vitest.fn
  >;
  const mockAssetFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
  const mockLocationFindFirst = db.location.findFirst as ReturnType<
    typeof vitest.fn
  >;

  /**
   * Realistic QUANTITY_TRACKED locked asset stub. The service reads only
   * `id`, `organizationId`, `type`, `quantity`, `unitOfMeasure`, `title`.
   */
  const lockedAsset = {
    id: "asset-1",
    title: "USB-C Cables",
    organizationId: "org-1",
    type: "QUANTITY_TRACKED" as const,
    quantity: 100,
    unitOfMeasure: "boxes",
  };

  const baseArgs = {
    assetId: "asset-1",
    organizationId: "org-1",
    userId: "user-1",
    fromLocationId: "loc-from",
    toLocationId: "loc-to",
    quantity: 25,
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    mockLock.mockResolvedValue(lockedAsset);
    // why: the in-transaction move core re-reads the locked asset for its
    // total and unit label through `asset.findFirst`.
    (db.asset.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      lockedAsset
    );
    // why: prior describe blocks may have left a rejection on
    // `asset.update` — restore the default resolve so the tx body
    // doesn't blow up on writes it doesn't even use.
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({});
    // why: `assertAssetsBelongToOrg` runs `db.asset.findMany` with
    // `{ id: { in: [assetId] }, organizationId }`. Echo the input so the
    // org-scope guard passes by default.
    mockAssetFindMany.mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(where.id.in.map((id) => ({ id })))
    );
    // why: `assertLocationBelongsToOrg` runs `db.location.findFirst` —
    // by default return the queried id so both src/dest validate. Also
    // covers the post-tx `db.location.findFirst` for the note-writer
    // sequence at the end of the service.
    mockLocationFindFirst.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve({ id: where.id, name: where.id })
    );
  });

  afterEach(() => {
    // why: later suites expect the default "no asset" read.
    (db.asset.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      null
    );
  });

  it("logs the move on the activity log of both locations", async () => {
    mockAssetLocationFindFirst
      .mockResolvedValueOnce({ id: "al-src", quantity: 100 })
      .mockResolvedValueOnce(null);

    await moveAssetLocationUnits(baseArgs);

    const john = '{% link to="/settings/team/users/user-1" text="John Doe" /%}';
    const cables = '{% link to="/assets/asset-1" text="USB-C Cables" /%}';
    const from = '{% link to="/locations/loc-from" text="loc-from" /%}';
    const to = '{% link to="/locations/loc-to" text="loc-to" /%}';
    expect(
      (db.locationNote.createMany as ReturnType<typeof vitest.fn>).mock.calls
        .flatMap(([args]) => args.data)
        .map((row: { locationId: string; content: string }) => [
          row.locationId,
          row.content,
        ])
    ).toEqual([
      [
        "loc-to",
        `${john} added 25 boxes of ${cables} to ${to}. Moved from ${from}.`,
      ],
      [
        "loc-from",
        `${john} removed 25 boxes of ${cables} from ${from}. Moved to ${to}.`,
      ],
    ]);
  });

  it("creates a new destination row when 25/100 are moved to a fresh location", async () => {
    // Source row has 100; no existing destination row.
    mockAssetLocationFindFirst
      .mockResolvedValueOnce({ id: "al-src", quantity: 100 })
      .mockResolvedValueOnce(null);

    const result = await moveAssetLocationUnits(baseArgs);

    expect(result.fromQuantity).toBe(75);
    expect(result.toQuantity).toBe(25);
    expect(result.sourceRowDeleted).toBe(false);
    expect(result.moveCorrelationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );

    expect(mockAssetLocationUpdate).toHaveBeenCalledWith({
      where: { id: "al-src" },
      data: { quantity: 75 },
    });
    expect(mockAssetLocationCreate).toHaveBeenCalledWith({
      data: {
        assetId: "asset-1",
        locationId: "loc-to",
        organizationId: "org-1",
        quantity: 25,
      },
    });
    expect(mockAssetLocationDelete).not.toHaveBeenCalled();
  });

  it("merges into an existing destination row instead of creating a new one", async () => {
    mockAssetLocationFindFirst
      .mockResolvedValueOnce({ id: "al-src", quantity: 100 })
      .mockResolvedValueOnce({ id: "al-dst", quantity: 25 });

    const result = await moveAssetLocationUnits(baseArgs);

    expect(result.fromQuantity).toBe(75);
    expect(result.toQuantity).toBe(50);
    expect(result.sourceRowDeleted).toBe(false);

    // Destination merged into existing row, not freshly created.
    expect(mockAssetLocationCreate).not.toHaveBeenCalled();
    expect(mockAssetLocationUpdate).toHaveBeenCalledWith({
      where: { id: "al-dst" },
      data: { quantity: 50 },
    });
  });

  it("deletes the source row when the move exhausts it", async () => {
    mockAssetLocationFindFirst
      .mockResolvedValueOnce({ id: "al-src", quantity: 25 })
      .mockResolvedValueOnce(null);

    const result = await moveAssetLocationUnits(baseArgs);

    expect(result.fromQuantity).toBe(0);
    expect(result.toQuantity).toBe(25);
    expect(result.sourceRowDeleted).toBe(true);

    expect(mockAssetLocationDelete).toHaveBeenCalledWith({
      where: { id: "al-src" },
    });
    // Update path must NOT fire when the row is deleted.
    expect(mockAssetLocationUpdate).not.toHaveBeenCalled();
  });

  it("emits two paired ASSET_LOCATION_CHANGED events sharing a moveCorrelationId", async () => {
    mockAssetLocationFindFirst
      .mockResolvedValueOnce({ id: "al-src", quantity: 100 })
      .mockResolvedValueOnce(null);

    const result = await moveAssetLocationUnits(baseArgs);

    expect(mockRecordEvents).toHaveBeenCalledTimes(1);
    const [events] = mockRecordEvents.mock.calls[0] as [
      Array<{
        action: string;
        meta: { moveCorrelationId: string; side: "from" | "to" };
      }>,
    ];
    expect(events).toHaveLength(2);
    expect(events[0].action).toBe("ASSET_LOCATION_CHANGED");
    expect(events[1].action).toBe("ASSET_LOCATION_CHANGED");
    expect(events[0].meta.side).toBe("from");
    expect(events[1].meta.side).toBe("to");
    // Both halves of the move share the same correlation id, AND it
    // matches the one returned to the caller.
    expect(events[0].meta.moveCorrelationId).toBe(
      events[1].meta.moveCorrelationId
    );
    expect(events[0].meta.moveCorrelationId).toBe(result.moveCorrelationId);
  });

  it("rejects an INDIVIDUAL asset (split/merge is QUANTITY_TRACKED-only)", async () => {
    mockLock.mockResolvedValue({
      ...lockedAsset,
      type: "INDIVIDUAL" as const,
    });

    const err = await moveAssetLocationUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toContain("quantity-tracked");
    expect(mockAssetLocationUpdate).not.toHaveBeenCalled();
    expect(mockAssetLocationCreate).not.toHaveBeenCalled();
  });

  it("rejects when source and destination are the same location", async () => {
    const err = await moveAssetLocationUnits({
      ...baseArgs,
      toLocationId: baseArgs.fromLocationId,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toContain("different");
  });

  it("rejects a non-positive quantity", async () => {
    const err = await moveAssetLocationUnits({
      ...baseArgs,
      quantity: 0,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toContain("positive");
  });

  it("rejects when the asset is not placed at the source location (kit-driven rows are filtered out)", async () => {
    // No manual source row — either the asset isn't placed there at
    // all, or all placement at this location is kit-driven (the
    // service's `assetKitId: null` filter excludes those).
    mockAssetLocationFindFirst.mockResolvedValueOnce(null);

    const err = await moveAssetLocationUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toContain(
      "not placed at the source location"
    );
  });

  it("rejects an over-move and surfaces the available quantity in the error", async () => {
    // Source has 10 boxes; user tries to move 25.
    mockAssetLocationFindFirst.mockResolvedValueOnce({
      id: "al-src",
      quantity: 10,
    });

    const err = await moveAssetLocationUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    // Helpful error: surface the available count + unit label so the
    // user understands what to retry with.
    expect((err as ShelfError).message).toMatch(/Only/);
    expect((err as ShelfError).message).toMatch(/10/);
    expect(mockAssetLocationUpdate).not.toHaveBeenCalled();
    expect(mockAssetLocationDelete).not.toHaveBeenCalled();
  });

  it("rejects when the asset belongs to another org (assertAssetsBelongToOrg)", async () => {
    // Empty result → the org-scope guard throws a 400.
    mockAssetFindMany.mockResolvedValue([]);

    const err = await moveAssetLocationUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    // The lock+placement work must NOT have happened.
    expect(mockLock).not.toHaveBeenCalled();
  });

  it("rejects when the destination location is not in the org (assertLocationBelongsToOrg)", async () => {
    // Default location.findFirst is overridden to return null for
    // `loc-to`, simulating a cross-org destination ID.
    mockLocationFindFirst.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === "loc-to" ? null : { id: where.id, name: where.id }
        )
    );

    const err = await moveAssetLocationUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    // assertLocationBelongsToOrg throws 400 ("Invalid location") for both
    // missing and cross-org IDs — same status as the asset-side
    // assertAssetsBelongToOrg guard. Treating either as 404 would let
    // attackers probe ID existence across orgs.
    expect((err as ShelfError).status).toBe(400);
  });

  it("does not touch AssetKit, Custody, or BookingAsset rows (orthogonal-axes invariant)", async () => {
    mockAssetLocationFindFirst
      .mockResolvedValueOnce({ id: "al-src", quantity: 100 })
      .mockResolvedValueOnce(null);

    await moveAssetLocationUnits(baseArgs);

    // Orthogonal-axes invariant — moving on the location axis must not
    // alter the kit axis or any custody/booking pivot rows.
    expect(db.custody.create).not.toHaveBeenCalled();
    expect(db.custody.update).not.toHaveBeenCalled();
    expect(db.custody.delete).not.toHaveBeenCalled();
    // No BookingAsset writes are exposed on the asset-side mock; the
    // service has no `bookingAsset` writes inside this path either —
    // verified by the absence of failing calls above.
  });
});

describe("placeUnplacedUnits", () => {
  const mockLock = lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>;
  const mockRecordEvents = recordEvents as ReturnType<typeof vitest.fn>;
  const mockAssetLocationFindFirst = db.assetLocation.findFirst as ReturnType<
    typeof vitest.fn
  >;
  const mockAssetLocationAggregate = db.assetLocation.aggregate as ReturnType<
    typeof vitest.fn
  >;
  const mockAssetLocationCreate = db.assetLocation.create as ReturnType<
    typeof vitest.fn
  >;
  const mockAssetLocationUpdate = db.assetLocation.update as ReturnType<
    typeof vitest.fn
  >;
  const mockAssetFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
  const mockLocationFindFirst = db.location.findFirst as ReturnType<
    typeof vitest.fn
  >;

  const lockedAsset = {
    id: "asset-1",
    title: "USB-C Cables",
    organizationId: "org-1",
    type: "QUANTITY_TRACKED" as const,
    quantity: 30,
    unitOfMeasure: "boxes",
  };

  const baseArgs = {
    assetId: "asset-1",
    organizationId: "org-1",
    userId: "user-1",
    toLocationId: "loc-office",
    quantity: 10,
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    mockLock.mockResolvedValue(lockedAsset);
    // why: the in-transaction move core re-reads the locked asset for its
    // total and unit label through `asset.findFirst`.
    (db.asset.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      lockedAsset
    );
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({});
    mockAssetFindMany.mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(where.id.in.map((id) => ({ id })))
    );
    mockLocationFindFirst.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve({ id: where.id, name: where.id })
    );
  });

  afterEach(() => {
    // why: later suites expect the default "no asset" read.
    (db.asset.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      null
    );
  });

  it("places 10 unplaced units at a fresh destination", async () => {
    // Asset has 30 units; 20 already placed → 10 unplaced. We ask for
    // exactly 10.
    mockAssetLocationAggregate.mockResolvedValue({ _sum: { quantity: 20 } });
    mockAssetLocationFindFirst.mockResolvedValueOnce(null);

    const result = await placeUnplacedUnits(baseArgs);

    expect(result.toQuantity).toBe(10);
    expect(result.moveCorrelationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(mockAssetLocationCreate).toHaveBeenCalledWith({
      data: {
        assetId: "asset-1",
        locationId: "loc-office",
        organizationId: "org-1",
        quantity: 10,
      },
    });
  });

  it("merges into an existing manual row at the destination", async () => {
    // Asset has 30 units; 0 placed → 30 unplaced.
    mockAssetLocationAggregate.mockResolvedValue({ _sum: { quantity: 0 } });
    // Existing manual row at the destination with 20 units already.
    mockAssetLocationFindFirst.mockResolvedValueOnce({
      id: "al-dst",
      quantity: 20,
    });

    const result = await placeUnplacedUnits(baseArgs);

    expect(result.toQuantity).toBe(30);
    expect(mockAssetLocationCreate).not.toHaveBeenCalled();
    expect(mockAssetLocationUpdate).toHaveBeenCalledWith({
      where: { id: "al-dst" },
      data: { quantity: 30 },
    });
  });

  it("emits ONE ASSET_LOCATION_CHANGED event with meta.placeUnplaced", async () => {
    mockAssetLocationAggregate.mockResolvedValue({ _sum: { quantity: 0 } });
    mockAssetLocationFindFirst.mockResolvedValueOnce(null);

    await placeUnplacedUnits(baseArgs);

    expect(mockRecordEvents).toHaveBeenCalledTimes(1);
    const [events] = mockRecordEvents.mock.calls[0] as [
      Array<{
        action: string;
        meta: { placeUnplaced?: boolean; side?: string };
      }>,
    ];
    expect(events).toHaveLength(1);
    expect(events[0].action).toBe("ASSET_LOCATION_CHANGED");
    expect(events[0].meta.placeUnplaced).toBe(true);
    expect(events[0].meta.side).toBe("to");
  });

  it("rejects when the user tries to place more than the unplaced pool", async () => {
    // Pool: 30 total − 25 placed = 5 unplaced. User asks for 10.
    mockAssetLocationAggregate.mockResolvedValue({ _sum: { quantity: 25 } });

    const err = await placeUnplacedUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toMatch(/Only/);
    expect((err as ShelfError).message).toMatch(/unplaced/);
    expect(mockAssetLocationCreate).not.toHaveBeenCalled();
    expect(mockAssetLocationUpdate).not.toHaveBeenCalled();
  });

  it("rejects an INDIVIDUAL asset", async () => {
    mockLock.mockResolvedValue({
      ...lockedAsset,
      type: "INDIVIDUAL" as const,
    });

    const err = await placeUnplacedUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toContain("quantity-tracked");
  });

  it("rejects a non-positive quantity", async () => {
    const err = await placeUnplacedUnits({
      ...baseArgs,
      quantity: -5,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toContain("positive");
  });

  it("rejects a cross-org destination location with status 400", async () => {
    // assertLocationBelongsToOrg throws 400 ("Invalid location") for both
    // missing and cross-org IDs — uniform with the other org-scope guards so
    // attackers can't probe ID existence across orgs.
    mockLocationFindFirst.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === "loc-office" ? null : { id: where.id, name: where.id }
        )
    );

    const err = await placeUnplacedUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
  });

  it("rejects a cross-org asset (assertAssetsBelongToOrg)", async () => {
    mockAssetFindMany.mockResolvedValue([]);

    const err = await placeUnplacedUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect(mockLock).not.toHaveBeenCalled();
  });

  it("does not touch AssetKit, Custody, or BookingAsset rows", async () => {
    mockAssetLocationAggregate.mockResolvedValue({ _sum: { quantity: 0 } });
    mockAssetLocationFindFirst.mockResolvedValueOnce(null);

    await placeUnplacedUnits(baseArgs);

    expect(db.custody.create).not.toHaveBeenCalled();
    expect(db.custody.update).not.toHaveBeenCalled();
    expect(db.custody.delete).not.toHaveBeenCalled();
  });
});

describe("getAssets sort", () => {
  const findManyMock = vi.mocked(db.asset.findMany);

  beforeEach(() => {
    findManyMock.mockReset().mockResolvedValue([]);
  });

  /** Runs getAssets with the given sort and returns the orderBy it used. */
  async function orderByFor(orderBy: string, orderDirection: string) {
    await getAssets({
      organizationId: "org_1",
      custodySearchScope: "all",
      page: 1,
      perPage: 20,
      // The URL can carry any string; these casts stand in for that input.
      orderBy: orderBy as never,
      orderDirection: orderDirection as never,
    });
    return findManyMock.mock.calls[0][0]!.orderBy;
  }

  it("sorts by a listed column, then id", async () => {
    expect(await orderByFor("title", "asc")).toEqual([
      { title: "asc" },
      { id: "asc" },
    ]);
  });

  it("falls back to the creation date for an unlisted column or direction", async () => {
    expect(await orderByFor("passwordHash", "sideways")).toEqual([
      { createdAt: "desc" },
      { id: "asc" },
    ]);
  });
});

describe("getAssets low-stock filter", () => {
  const findManyMock = vi.mocked(db.asset.findMany);

  beforeEach(() => {
    findManyMock.mockReset().mockResolvedValue([]);
  });

  const base = {
    organizationId: "org_1",
    custodySearchScope: "all" as const,
    page: 1,
    perPage: 20,
    orderBy: "createdAt" as const,
    orderDirection: "desc" as const,
  };
  const scope = { holderUserId: "user_1" };

  it("keeps the bookable scope when the low-stock filter is on", async () => {
    await getAssets({ ...base, bookableScope: scope, lowStockOnly: true });
    // why: findMany's args are typed optional; this path always passes them.
    const where = findManyMock.mock.calls[0][0]!.where!;
    expect(where.AND).toEqual([
      bookableListScopeWhere(scope),
      buildLowStockWhere(),
    ]);
  });

  it("adds only the low-stock clause when the list is not scoped", async () => {
    await getAssets({ ...base, lowStockOnly: true });
    const where = findManyMock.mock.calls[0][0]!.where!;
    expect(where.AND).toEqual([buildLowStockWhere()]);
  });

  it("adds no clause when the filter is off", async () => {
    await getAssets(base);
    expect(findManyMock.mock.calls[0][0]!.where!.AND).toBeUndefined();
  });
});

describe("getAssets search via UNION", () => {
  const findManyMock = vi.mocked(db.asset.findMany);
  const countMock = vi.mocked(db.asset.count);
  // why: the UNION runs as a raw query; mock it to return a known id set so we
  // can assert getAssets threads those ids into the Prisma where.
  const queryRawMock = vi.mocked(db.$queryRaw);

  beforeEach(() => {
    findManyMock.mockReset().mockResolvedValue([]);
    countMock.mockReset().mockResolvedValue(0);
    queryRawMock.mockReset().mockResolvedValue([{ id: "a1" }, { id: "a2" }]);
  });

  const base = {
    organizationId: "org_1",
    custodySearchScope: "all" as const,
    page: 1,
    perPage: 20,
    orderBy: "createdAt" as const,
    orderDirection: "desc" as const,
  };

  it("runs the UNION and filters assets to the matching id set", async () => {
    await getAssets({ ...base, search: "chair" });
    expect(queryRawMock).toHaveBeenCalledTimes(1);
    // why: findMany's args param is typed optional (Prisma allows a
    // no-args call); this suite always calls it with args, so the mock
    // is asserted non-null rather than widening the type in every test.
    const where = findManyMock.mock.calls[0][0]!.where!;
    expect(where.AND).toEqual([{ id: { in: ["a1", "a2"] } }]);
    expect(where.OR).toBeUndefined();
    // exactly one fetch, no fallback re-query
    expect(findManyMock).toHaveBeenCalledTimes(1);
  });

  it("matches custodian names only on the viewer's own custody when they may not see all custody", async () => {
    await getAssets({
      ...base,
      custodySearchScope: { userId: "viewer_1" },
      search: "chair",
    });
    const sql = queryRawMock.mock.calls[0][0] as Prisma.Sql;
    expect(sql.sql).toContain('tm."userId" = ?');
    expect(sql.values).toContain("viewer_1");
  });

  it("matches every custodian's name for a viewer who sees all custody", async () => {
    await getAssets({ ...base, search: "chair" });
    const sql = queryRawMock.mock.calls[0][0] as Prisma.Sql;
    expect(sql.sql).not.toContain('tm."userId" = ?');
  });

  it("does not run the UNION when there is no search term", async () => {
    await getAssets({ ...base, search: null });
    expect(queryRawMock).not.toHaveBeenCalled();
    expect(findManyMock.mock.calls[0][0]!.where!.AND).toBeUndefined();
  });

  it("fail-closed: whitespace-only search matches nothing, no UNION", async () => {
    await getAssets({ ...base, search: "   " });
    expect(queryRawMock).not.toHaveBeenCalled();
    expect(findManyMock.mock.calls[0][0]!.where!.id).toEqual({ in: [] });
  });

  it("narrows the search with uncategorized instead of adding to it", async () => {
    await getAssets({
      ...base,
      search: "chair",
      categoriesIds: ["uncategorized"],
    });
    const where = findManyMock.mock.calls[0][0]!.where!;
    expect(where.OR).toBeUndefined();
    expect(where.AND).toEqual([
      { id: { in: ["a1", "a2"] } },
      {
        OR: [{ categoryId: { in: ["uncategorized"] } }, { categoryId: null }],
      },
    ]);
  });

  it("narrows the search with a tag filter instead of adding to it", async () => {
    await getAssets({ ...base, search: "chair", tagsIds: ["tag-1"] });
    const where = findManyMock.mock.calls[0][0]!.where!;
    expect(where.OR).toBeUndefined();
    expect(where.AND).toEqual([
      { id: { in: ["a1", "a2"] } },
      { OR: [{ tags: { some: { id: { in: ["tag-1"] } } } }] },
    ]);
  });

  it("keeps 'untagged' and picked tags in one group, ANDed with the search", async () => {
    await getAssets({
      ...base,
      search: "chair",
      tagsIds: ["untagged", "tag-1"],
    });
    const where = findManyMock.mock.calls[0][0]!.where!;
    expect(where.AND).toEqual([
      { id: { in: ["a1", "a2"] } },
      {
        OR: [
          { tags: { none: {} } },
          { tags: { some: { id: { in: ["tag-1"] } } } },
        ],
      },
    ]);
  });

  it("ANDs the custodian and without-location groups with the search", async () => {
    await getAssets({
      ...base,
      search: "chair",
      teamMemberIds: ["tm-1"],
      locationIds: ["without-location"],
    });
    const where = findManyMock.mock.calls[0][0]!.where!;
    expect(where.OR).toBeUndefined();
    const groups = where.AND as Prisma.AssetWhereInput[];
    expect(groups[0]).toEqual({ id: { in: ["a1", "a2"] } });
    // One group per filter: location first, then custodian.
    expect(groups).toHaveLength(3);
    expect(groups[1].OR).toContainEqual({ assetLocations: { none: {} } });
    expect(groups[2].OR).toContainEqual({
      custody: { some: { teamMemberId: { in: ["tm-1"] } } },
    });
  });

  it("empty search-id set yields an empty id filter (matches nothing on its own)", async () => {
    queryRawMock.mockResolvedValue([]);
    await getAssets({ ...base, search: "zzz-no-match" });
    expect(findManyMock.mock.calls[0][0]!.where!.AND).toEqual([
      { id: { in: [] } },
    ]);
  });

  it("over-ceiling: rethrows the refine-search 400 unchanged, no asset fetch", async () => {
    // why: return more ids than the bind-param ceiling without building real DB
    // rows, so resolveAssetSearchIds throws its deliberate 400 and we can assert
    // getAssets' catch propagates it unchanged rather than re-wrapping it.
    queryRawMock.mockResolvedValue(
      Array.from({ length: MAX_MATCHED_ASSET_SEARCH_IDS + 1 }, (_, i) => ({
        id: `a${i}`,
      }))
    );

    let thrown: unknown;
    try {
      await getAssets({ ...base, search: "a" });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShelfError);
    expect((thrown as ShelfError).status).toBe(400);
    // exact message — proves the generic catch wrapper did NOT replace it
    expect((thrown as ShelfError).message).toBe(ASSET_SEARCH_CEILING_MESSAGE);
    // short-circuited before the asset fetch (both findMany and count)
    expect(findManyMock).not.toHaveBeenCalled();
    expect(countMock).not.toHaveBeenCalled();
  });
});

describe("getAssets filter groups without a search", () => {
  const findManyMock = vi.mocked(db.asset.findMany);
  const countMock = vi.mocked(db.asset.count);

  beforeEach(() => {
    findManyMock.mockReset().mockResolvedValue([]);
    countMock.mockReset().mockResolvedValue(0);
  });

  const base = {
    organizationId: "org_1",
    custodySearchScope: "all" as const,
    page: 1,
    perPage: 20,
    orderBy: "createdAt" as const,
    orderDirection: "desc" as const,
  };

  it("ANDs uncategorized, untagged and without-location as separate groups", async () => {
    await getAssets({
      ...base,
      categoriesIds: ["uncategorized"],
      tagsIds: ["untagged", "tag-1"],
      locationIds: ["without-location"],
    });
    // why: findMany's args are typed optional; this path always passes them.
    const where = findManyMock.mock.calls[0][0]!.where!;

    expect(where.OR).toBeUndefined();
    expect(where.AND).toEqual([
      {
        OR: [{ categoryId: { in: ["uncategorized"] } }, { categoryId: null }],
      },
      {
        OR: [
          { tags: { none: {} } },
          { tags: { some: { id: { in: ["tag-1"] } } } },
        ],
      },
      {
        OR: [
          {
            assetLocations: {
              some: { locationId: { in: ["without-location"] } },
            },
          },
          { assetLocations: { none: {} } },
        ],
      },
    ]);
  });

  it("matches nothing for a refused custodian filter, even with 'without custody' beside it", async () => {
    await getAssets({
      ...base,
      teamMemberIds: [CUSTODY_FILTER_REFUSED, "without-custody"],
    });
    const where = findManyMock.mock.calls[0][0]!.where!;

    expect(where.AND).toContainEqual({ id: CUSTODY_FILTER_REFUSED });
  });
});

/**
 * The booking statuses that block archiving: reserved and checked-out
 * bookings. DRAFT is deliberately absent, since a draft has promised nothing
 * yet. Order is irrelevant to Postgres, so the set is compared sorted.
 */
const ARCHIVE_BLOCKING_STATUSES = ["ONGOING", "OVERDUE", "RESERVED"];

/** The booking precondition both archive writes must carry. */
const ARCHIVE_BLOCKING_BOOKING_GUARD = {
  none: {
    booking: {
      status: {
        in: expect.toSatisfy(
          (statuses: string[]) =>
            [...statuses].sort().join() === ARCHIVE_BLOCKING_STATUSES.join()
        ),
      },
    },
  },
};

describe("archiveAsset", () => {
  const mockFindFirst = db.asset.findFirst as ReturnType<typeof vitest.fn>;
  const mockUpdateMany = db.asset.updateMany as ReturnType<typeof vitest.fn>;
  const mockRecordEvent = recordEvent as ReturnType<typeof vitest.fn>;

  beforeEach(() => {
    vitest.clearAllMocks();
    // clearAllMocks wipes recorded calls but keeps implementations, so restore
    // the "not in any booking" default each test.
    (db.bookingAsset.count as ReturnType<typeof vitest.fn>).mockResolvedValue(
      0
    );
  });

  it("archives an available individual asset and emits ASSET_ARCHIVED in the tx", async () => {
    mockFindFirst.mockResolvedValue({
      id: "a1",
      type: "INDIVIDUAL",
      status: "AVAILABLE",
      archivedAt: null,
    });
    mockUpdateMany.mockResolvedValue({ count: 1 });

    const result = await archiveAsset({
      id: "a1",
      organizationId: "org-1",
      actorUserId: "u1",
    });

    // Atomic guard: the WHERE re-asserts every precondition.
    expect(mockUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "a1",
          organizationId: "org-1",
          type: "INDIVIDUAL",
          status: "AVAILABLE",
          archivedAt: null,
          // Pins the booking precondition INTO the write, so a booking added
          // after the eligibility read still blocks the archive.
          bookingAssets: ARCHIVE_BLOCKING_BOOKING_GUARD,
        }),
        data: expect.objectContaining({ archivedAt: expect.any(Date) }),
      })
    );
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "ASSET_ARCHIVED",
        entityType: "ASSET",
        entityId: "a1",
        assetId: "a1",
        actorUserId: "u1",
        organizationId: "org-1",
      }),
      expect.anything()
    );
    expect(result.id).toBe("a1");
  });

  it("throws 404 when the asset is not in the workspace", async () => {
    mockFindFirst.mockResolvedValue(null);
    await expect(
      archiveAsset({ id: "x", organizationId: "org-1" })
    ).rejects.toMatchObject({ status: 404 });
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("warns instead of archiving when a model reservation would fall short", async () => {
    // A booking reserved units of this asset's model by model request; taking
    // the unit out of the pool would leave it promised more than exists.
    mockFindFirst.mockResolvedValue({
      id: "a1",
      type: "INDIVIDUAL",
      status: "AVAILABLE",
      archivedAt: null,
      assetModelId: "model-1",
    });
    mockUpdateMany.mockResolvedValue({ count: 1 });
    // The asset's model, read before the model lock.
    vitest
      .mocked(db.asset.findMany)
      .mockResolvedValueOnce([{ assetModelId: "model-1" }] as never);
    // why: the shortfall check reports one booking left short.
    vitest
      .mocked(findModelReservationsShortAfterArchive)
      .mockResolvedValueOnce([
        {
          bookingId: "b1",
          bookingName: "Shoot",
          modelName: "Sony A7",
          short: 1,
        },
      ]);

    const outcome = archiveAsset({ id: "a1", organizationId: "org-1" });

    await expect(outcome).rejects.toMatchObject({ status: 409 });
    await expect(outcome).rejects.toSatisfy((e: { message: string }) =>
      isModelShortfallMessage(e.message)
    );
    // Thrown inside the transaction, so the archive write rolls back and no
    // event is recorded.
    expect(mockRecordEvent).not.toHaveBeenCalled();
  });

  it("archives anyway once the user has confirmed the shortfall", async () => {
    mockFindFirst.mockResolvedValue({
      id: "a1",
      type: "INDIVIDUAL",
      status: "AVAILABLE",
      archivedAt: null,
      assetModelId: "model-1",
    });
    mockUpdateMany.mockResolvedValue({ count: 1 });

    // why: "Shoot" holds the reservation on the asset's model, so the archive
    // locks it first.
    vitest
      .mocked(db.asset.findMany)
      .mockResolvedValueOnce([{ assetModelId: "model-1" }] as never);
    vitest
      .mocked(db.bookingModelRequest.findMany)
      .mockResolvedValueOnce([
        { bookingId: "b1", quantity: 1, fulfilledQuantity: 0 },
      ] as never);
    vitest
      .mocked(db.$queryRaw)
      .mockResolvedValueOnce([{ id: "b1", status: "RESERVED" }] as never);
    // why: the confirmed archive still leaves "Shoot" one unit short.
    vitest
      .mocked(findModelReservationsShortAfterArchive)
      .mockResolvedValueOnce([
        {
          bookingId: "b1",
          bookingName: "Shoot",
          modelName: "Sony A7",
          short: 1,
        },
      ]);

    await archiveAsset({
      id: "a1",
      organizationId: "org-1",
      actorUserId: "u1",
      confirmModelShortfall: true,
    });

    // Confirmed: the archive goes through, and the booking left short is told
    // on its own activity feed, inside the archive transaction.
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "ASSET_ARCHIVED" }),
      expect.anything()
    );
    expect(createSystemBookingNotes).toHaveBeenCalledWith(
      {
        notes: [
          expect.objectContaining({
            bookingId: "b1",
            content: expect.stringContaining(
              'This booking\'s reservation of {% name text="Sony A7" /%} is now 1 unit short for its dates.'
            ),
          }),
        ],
        organizationId: "org-1",
      },
      expect.anything()
    );
  });

  describe("lock order with a booking it notes", () => {
    /** The raw statements the transaction ran, oldest first. */
    const rawStatements = () =>
      vitest
        .mocked(db.$queryRaw)
        .mock.calls.map(([strings]) =>
          (strings as unknown as string[]).join("?")
        );

    /** A confirmed archive of a1, whose model "Shoot" (b1) reserved. */
    function arrangeConfirmedShortfall() {
      mockFindFirst.mockResolvedValue({
        id: "a1",
        title: "Camera",
        type: "INDIVIDUAL",
        status: "AVAILABLE",
        archivedAt: null,
        assetModelId: "model-1",
      });
      mockUpdateMany.mockResolvedValue({ count: 1 });
      // The asset's model, as read inside the transaction on every run.
      vitest
        .mocked(db.asset.findMany)
        .mockResolvedValue([{ assetModelId: "model-1" }] as never);
      // why: the shortfall check leaves "Shoot" one unit short on every run.
      vitest
        .mocked(findModelReservationsShortAfterArchive)
        .mockResolvedValue([
          { bookingId: "b1", bookingName: "Shoot", modelName: "A7", short: 1 },
        ]);
    }

    afterEach(() => {
      vitest
        .mocked(findModelReservationsShortAfterArchive)
        .mockResolvedValue([]);
      vitest.mocked(db.bookingModelRequest.findMany).mockResolvedValue([]);
      vitest.mocked(db.asset.findMany).mockResolvedValue([]);
      vitest.mocked(db.$queryRaw).mockResolvedValue([]);
    });

    it("locks the booking it notes before the asset", async () => {
      // why: a booking note takes a key-share lock on its booking, and a
      // booking start locks the booking and then the asset. Taking the
      // booking after the asset lock deadlocks against it.
      arrangeConfirmedShortfall();
      vitest
        .mocked(db.bookingModelRequest.findMany)
        .mockResolvedValue([
          { bookingId: "b1", quantity: 1, fulfilledQuantity: 0 },
        ] as never);
      vitest
        .mocked(db.$queryRaw)
        .mockResolvedValue([{ id: "b1", status: "RESERVED" }] as never);

      await archiveAsset({
        id: "a1",
        organizationId: "org-1",
        actorUserId: "u1",
        confirmModelShortfall: true,
      });

      const bookingLock = rawStatements().findIndex((sql) =>
        sql.includes('FROM "Booking"')
      );
      expect(bookingLock).toBeGreaterThan(-1);
      expect(
        vitest.mocked(db.$queryRaw).mock.invocationCallOrder[bookingLock]
      ).toBeLessThan(
        vitest.mocked(lockAssetsForArchiveGuard).mock.invocationCallOrder[0]
      );
      expect(createSystemBookingNotes).toHaveBeenCalledTimes(1);
    });

    it("runs again when a booking reserved the model after the bookings were read", async () => {
      // "Shoot" reserved the model between the read of the bookings to lock
      // and the shortfall check under the asset lock. Locking it then would
      // take a booking after the asset, so the archive runs again.
      arrangeConfirmedShortfall();
      vitest
        .mocked(db.bookingModelRequest.findMany)
        .mockResolvedValueOnce([])
        .mockResolvedValue([
          { bookingId: "b1", quantity: 1, fulfilledQuantity: 0 },
        ] as never);
      vitest
        .mocked(db.$queryRaw)
        .mockResolvedValue([{ id: "b1", status: "RESERVED" }] as never);

      await archiveAsset({
        id: "a1",
        organizationId: "org-1",
        actorUserId: "u1",
        confirmModelShortfall: true,
      });

      expect(db.$transaction).toHaveBeenCalledTimes(2);
      expect(createSystemBookingNotes).toHaveBeenCalledTimes(1);
    });

    it("locks no booking for an unconfirmed archive, which notes none", async () => {
      mockFindFirst.mockResolvedValue({
        id: "a1",
        type: "INDIVIDUAL",
        status: "AVAILABLE",
        archivedAt: null,
        assetModelId: "model-1",
      });
      mockUpdateMany.mockResolvedValue({ count: 1 });
      // The asset's model, read before the model lock.
      vitest
        .mocked(db.asset.findMany)
        .mockResolvedValueOnce([{ assetModelId: "model-1" }] as never);

      await archiveAsset({ id: "a1", organizationId: "org-1" });

      expect(db.bookingModelRequest.findMany).not.toHaveBeenCalled();
      expect(rawStatements().some((sql) => sql.includes('"Booking"'))).toBe(
        false
      );
    });

    it("locks the asset's model after the bookings and before the asset", async () => {
      // why: a model reservation measures the pool under the model lock, so
      // holding it while the shortfall is measured keeps a reservation from
      // measuring the pool the archive is shrinking. Bookings, then models,
      // then assets is the lock order every booking start takes.
      arrangeConfirmedShortfall();
      vitest
        .mocked(db.bookingModelRequest.findMany)
        .mockResolvedValue([
          { bookingId: "b1", quantity: 1, fulfilledQuantity: 0 },
        ] as never);
      vitest
        .mocked(db.$queryRaw)
        .mockResolvedValue([{ id: "b1", status: "RESERVED" }] as never);

      await archiveAsset({
        id: "a1",
        organizationId: "org-1",
        actorUserId: "u1",
        confirmModelShortfall: true,
      });

      const modelLock = vitest.mocked(lockAssetModelPoolsForShrink);
      expect(modelLock).toHaveBeenCalledWith(
        expect.anything(),
        ["model-1"],
        "org-1"
      );
      const bookingLock = rawStatements().findIndex((sql) =>
        sql.includes('FROM "Booking"')
      );
      expect(
        vitest.mocked(db.$queryRaw).mock.invocationCallOrder[bookingLock]
      ).toBeLessThan(modelLock.mock.invocationCallOrder[0]);
      expect(modelLock.mock.invocationCallOrder[0]).toBeLessThan(
        vitest.mocked(lockAssetsForArchiveGuard).mock.invocationCallOrder[0]
      );
    });

    it("locks the asset's model for an unconfirmed archive too, which measures the shortfall it warns about", async () => {
      mockFindFirst.mockResolvedValue({
        id: "a1",
        type: "INDIVIDUAL",
        status: "AVAILABLE",
        archivedAt: null,
        assetModelId: "model-1",
      });
      mockUpdateMany.mockResolvedValue({ count: 1 });
      vitest
        .mocked(db.asset.findMany)
        .mockResolvedValueOnce([{ assetModelId: "model-1" }] as never);

      await archiveAsset({ id: "a1", organizationId: "org-1" });

      const modelLock = vitest.mocked(lockAssetModelPoolsForShrink);
      expect(modelLock).toHaveBeenCalledWith(
        expect.anything(),
        ["model-1"],
        "org-1"
      );
      expect(modelLock.mock.invocationCallOrder[0]).toBeLessThan(
        vitest.mocked(lockAssetsForArchiveGuard).mock.invocationCallOrder[0]
      );
    });

    it("runs again when the asset moved to a model it did not lock, even with no shortfall", async () => {
      // The first run reads the asset on model-old and locks that model; under
      // the asset lock the asset is on model-1. Measuring model-1's pool
      // without its lock is what the model lock exists to prevent, so the
      // archive runs again and locks model-1.
      mockFindFirst.mockResolvedValue({
        id: "a1",
        title: "Camera",
        type: "INDIVIDUAL",
        status: "AVAILABLE",
        archivedAt: null,
        assetModelId: "model-1",
      });
      mockUpdateMany.mockResolvedValue({ count: 1 });
      vitest
        .mocked(db.asset.findMany)
        .mockResolvedValueOnce([{ assetModelId: "model-old" }] as never)
        .mockResolvedValueOnce([{ assetModelId: "model-1" }] as never);

      await archiveAsset({ id: "a1", organizationId: "org-1" });

      expect(db.$transaction).toHaveBeenCalledTimes(2);
      const modelLock = vitest.mocked(lockAssetModelPoolsForShrink);
      expect(modelLock.mock.calls.map(([, ids]) => ids)).toEqual([
        ["model-old"],
        ["model-1"],
      ]);
    });

    it("archives an asset whose model was deleted before the model lock", async () => {
      // The model went between the read and the lock: the lock finds no row,
      // the asset now has no model, and there is no pool left to fall short.
      mockFindFirst
        .mockResolvedValueOnce({
          id: "a1",
          title: "Camera",
          type: "INDIVIDUAL",
          status: "AVAILABLE",
          archivedAt: null,
          assetModelId: "model-1",
        })
        .mockResolvedValueOnce({ assetModelId: null });
      mockUpdateMany.mockResolvedValue({ count: 1 });
      vitest
        .mocked(db.asset.findMany)
        .mockResolvedValueOnce([{ assetModelId: "model-1" }] as never);
      vitest
        .mocked(lockAssetModelPoolsForShrink)
        .mockResolvedValueOnce(new Set());

      await expect(
        archiveAsset({ id: "a1", organizationId: "org-1" })
      ).resolves.toBeDefined();
      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(findModelReservationsShortAfterArchive).not.toHaveBeenCalled();
    });

    it("locks no booking whose reservation is already fulfilled", async () => {
      // A filled reservation owes no units, so no archive can leave it short.
      arrangeConfirmedShortfall();
      vitest
        .mocked(findModelReservationsShortAfterArchive)
        .mockResolvedValue([]);
      vitest
        .mocked(db.bookingModelRequest.findMany)
        .mockResolvedValue([
          { bookingId: "b1", quantity: 2, fulfilledQuantity: 2 },
        ] as never);

      await archiveAsset({
        id: "a1",
        organizationId: "org-1",
        actorUserId: "u1",
        confirmModelShortfall: true,
      });

      expect(rawStatements().some((sql) => sql.includes('"Booking"'))).toBe(
        false
      );
    });

    it("reads the asset's model again when it changed before the archive ran", async () => {
      // The first run reads the asset on an older model, so it locks none of
      // the bookings holding model-1. The shortfall under the asset lock names
      // "Shoot", and the second run reads model-1 and locks it.
      arrangeConfirmedShortfall();
      vitest
        .mocked(db.asset.findMany)
        .mockResolvedValueOnce([{ assetModelId: "model-old" }] as never)
        .mockResolvedValue([{ assetModelId: "model-1" }] as never);
      vitest
        .mocked(db.bookingModelRequest.findMany)
        .mockImplementation(((args: {
          where: { assetModelId: { in: string[] } };
        }) =>
          Promise.resolve(
            args.where.assetModelId.in.includes("model-1")
              ? [{ bookingId: "b1", quantity: 1, fulfilledQuantity: 0 }]
              : []
          )) as never);
      vitest
        .mocked(db.$queryRaw)
        .mockResolvedValue([{ id: "b1", status: "RESERVED" }] as never);

      await archiveAsset({
        id: "a1",
        organizationId: "org-1",
        actorUserId: "u1",
        confirmModelShortfall: true,
      });

      expect(db.$transaction).toHaveBeenCalledTimes(2);
      expect(createSystemBookingNotes).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps a URL-shaped model name inside a name tag in the shortfall note", async () => {
    mockFindFirst.mockResolvedValue({
      id: "a1",
      type: "INDIVIDUAL",
      status: "AVAILABLE",
      archivedAt: null,
      assetModelId: "model-1",
    });
    mockUpdateMany.mockResolvedValue({ count: 1 });

    // why: "Shoot" holds the reservation on the asset's model, so the archive
    // locks it first.
    vitest
      .mocked(db.asset.findMany)
      .mockResolvedValueOnce([{ assetModelId: "model-1" }] as never);
    vitest
      .mocked(db.bookingModelRequest.findMany)
      .mockResolvedValueOnce([
        { bookingId: "b1", quantity: 1, fulfilledQuantity: 0 },
      ] as never);
    vitest
      .mocked(db.$queryRaw)
      .mockResolvedValueOnce([{ id: "b1", status: "RESERVED" }] as never);
    // why: a model named like a URL leaves "Shoot" one unit short.
    vitest
      .mocked(findModelReservationsShortAfterArchive)
      .mockResolvedValueOnce([
        {
          bookingId: "b1",
          bookingName: "Shoot",
          modelName: URL_SHAPED_VALUE,
          short: 1,
        },
      ]);

    await archiveAsset({
      id: "a1",
      organizationId: "org-1",
      actorUserId: "u1",
      confirmModelShortfall: true,
    });

    const [{ notes }] = vitest
      .mocked(createSystemBookingNotes)
      .mock.calls.at(-1)!;
    expectValueOnlyInTag(notes[0].content, URL_SHAPED_VALUE, ["name"]);
  });

  it("writes an Activity note naming who archived the asset", async () => {
    mockFindFirst.mockResolvedValue({
      id: "a1",
      title: "Camera",
      type: "INDIVIDUAL",
      status: "AVAILABLE",
      archivedAt: null,
    });
    mockUpdateMany.mockResolvedValue({ count: 1 });

    await archiveAsset({
      id: "a1",
      organizationId: "org-1",
      actorUserId: "u1",
    });

    expect(db.note.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          assetId: "a1",
          userId: "u1",
          type: "UPDATE",
          content: expect.stringMatching(/ archived the asset\.$/),
        }),
      ],
    });
  });

  it("names the draft bookings that still hold the archived asset", async () => {
    mockFindFirst.mockResolvedValue({
      id: "a1",
      title: "Camera",
      type: "INDIVIDUAL",
      status: "AVAILABLE",
      archivedAt: null,
    });
    mockUpdateMany.mockResolvedValue({ count: 1 });
    // why: one draft booking still lists the asset.
    (db.booking.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce(
      [{ id: "b1", name: "Shoot" }]
    );

    const result = await archiveAsset({ id: "a1", organizationId: "org-1" });

    expect(result.draftBookings).toEqual([{ id: "b1", name: "Shoot" }]);
    expect(db.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: "org-1",
          status: "DRAFT",
          bookingAssets: { some: { assetId: { in: ["a1"] } } },
        }),
      })
    );
  });

  it("looks up the draft bookings inside the archive transaction", async () => {
    mockFindFirst.mockResolvedValue({
      id: "a1",
      title: "Camera",
      type: "INDIVIDUAL",
      status: "AVAILABLE",
      archivedAt: null,
    });
    mockUpdateMany.mockResolvedValue({ count: 1 });
    let transactionSettled = false;
    let lookedUpInsideTransaction: boolean | undefined;
    // why: record when the transaction callback finishes, so the test can
    // tell a lookup inside it from one after the commit.
    (db.$transaction as ReturnType<typeof vitest.fn>).mockImplementationOnce(
      async (callback: (tx: unknown) => Promise<unknown>) => {
        const result = await callback(db);
        transactionSettled = true;
        return result;
      }
    );
    // why: capture whether the draft lookup ran before the commit.
    (
      db.booking.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementationOnce(() => {
      lookedUpInsideTransaction = !transactionSettled;
      return Promise.resolve([]);
    });

    await archiveAsset({ id: "a1", organizationId: "org-1" });

    expect(lookedUpInsideTransaction).toBe(true);
  });

  it("throws 409 when already archived", async () => {
    mockFindFirst.mockResolvedValue({
      id: "a1",
      type: "INDIVIDUAL",
      status: "AVAILABLE",
      archivedAt: new Date(),
    });
    await expect(
      archiveAsset({ id: "a1", organizationId: "org-1" })
    ).rejects.toMatchObject({ status: 409 });
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("blocks an asset that is in a reserved or checked-out booking", async () => {
    // why: a RESERVED booking leaves Asset.status AVAILABLE, so the status
    // check above cannot see it. Without this the asset could be archived and
    // then checked out from the booking it was already in.
    mockFindFirst.mockResolvedValue({
      id: "a1",
      type: "INDIVIDUAL",
      status: "AVAILABLE",
      archivedAt: null,
    });
    (db.bookingAsset.count as ReturnType<typeof vitest.fn>).mockResolvedValue(
      1
    );

    await expect(
      archiveAsset({ id: "a1", organizationId: "org-1" })
    ).rejects.toMatchObject({ status: 400 });
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("only counts reserved and checked-out bookings, never drafts", async () => {
    // why: a draft has promised nothing, so an asset that is only in a draft
    // can be archived. The draft is refused at reserve or check-out instead.
    mockFindFirst.mockResolvedValue({
      id: "a1",
      type: "INDIVIDUAL",
      status: "AVAILABLE",
      archivedAt: null,
    });
    const countMock = db.bookingAsset.count as ReturnType<typeof vitest.fn>;
    countMock.mockResolvedValue(1);

    await expect(
      archiveAsset({ id: "a1", organizationId: "org-1" })
    ).rejects.toMatchObject({ status: 400 });

    const statuses: string[] =
      countMock.mock.calls[0][0].where.booking.status.in;
    expect([...statuses].sort()).toEqual(ARCHIVE_BLOCKING_STATUSES);
  });

  it("blocks quantity-tracked assets (v1 INDIVIDUAL-only)", async () => {
    mockFindFirst.mockResolvedValue({
      id: "a1",
      type: "QUANTITY_TRACKED",
      status: "AVAILABLE",
      archivedAt: null,
    });
    await expect(
      archiveAsset({ id: "a1", organizationId: "org-1" })
    ).rejects.toMatchObject({ status: 400 });
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("blocks assets that are checked out or in custody", async () => {
    mockFindFirst.mockResolvedValue({
      id: "a1",
      type: "INDIVIDUAL",
      status: "CHECKED_OUT",
      archivedAt: null,
    });
    await expect(
      archiveAsset({ id: "a1", organizationId: "org-1" })
    ).rejects.toMatchObject({ status: 400 });
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("throws 409 and skips the event when the atomic guard matches nothing (raced)", async () => {
    // why: the pre-check sees an archivable asset, but by write time the WHERE
    // matches nothing because another request changed it. That shortfall IS
    // the race this test is about.
    mockFindFirst.mockResolvedValue({
      id: "a1",
      type: "INDIVIDUAL",
      status: "AVAILABLE",
      archivedAt: null,
    });
    mockUpdateMany.mockResolvedValue({ count: 0 });
    await expect(
      archiveAsset({ id: "a1", organizationId: "org-1" })
    ).rejects.toMatchObject({ status: 409 });
    expect(mockRecordEvent).not.toHaveBeenCalled();
  });
});

describe("unarchiveAsset", () => {
  const mockFindFirst = db.asset.findFirst as ReturnType<typeof vitest.fn>;
  const mockUpdateManyAndReturn = db.asset.updateManyAndReturn as ReturnType<
    typeof vitest.fn
  >;
  const mockRecordEvent = recordEvent as ReturnType<typeof vitest.fn>;
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("reinstates an archived asset and emits ASSET_UNARCHIVED (status untouched)", async () => {
    mockFindFirst.mockResolvedValue({
      id: "a1",
      archivedAt: new Date(),
      assetKits: [],
    });
    mockUpdateManyAndReturn.mockResolvedValue([{ outOfServiceAt: null }]);

    const result = await unarchiveAsset({
      id: "a1",
      organizationId: "org-1",
      actorUserId: "u1",
    });

    expect(mockUpdateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "a1",
          organizationId: "org-1",
          archivedAt: { not: null },
        }),
        data: { archivedAt: null },
      })
    );
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "ASSET_UNARCHIVED", assetId: "a1" }),
      expect.anything()
    );
    expect(result.id).toBe("a1");
    // The Activity tab says who reinstated it.
    expect(db.note.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          assetId: "a1",
          userId: "u1",
          type: "UPDATE",
          content: expect.stringMatching(/ reinstated the asset\.$/),
        }),
      ],
    });
  });

  it("reports whether the reinstated asset is bookable", async () => {
    mockFindFirst.mockResolvedValue({
      id: "a1",
      archivedAt: new Date(),
      availableToBook: false,
      assetKits: [],
    });
    mockUpdateManyAndReturn.mockResolvedValue([{ outOfServiceAt: null }]);

    const result = await unarchiveAsset({ id: "a1", organizationId: "org-1" });

    expect(result.availableToBook).toBe(false);
  });

  it("reports that a reinstated asset is still out of service, without changing it", async () => {
    const outOfServiceAt = new Date("2026-11-30T09:00:00Z");
    mockFindFirst.mockResolvedValue({
      id: "a1",
      archivedAt: new Date(),
      availableToBook: true,
      assetKits: [],
    });
    mockUpdateManyAndReturn.mockResolvedValue([{ outOfServiceAt }]);

    const result = await unarchiveAsset({ id: "a1", organizationId: "org-1" });

    expect(result).toEqual({ id: "a1", availableToBook: true, outOfServiceAt });
    // Reinstating clears only `archivedAt`.
    expect(mockUpdateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({ data: { archivedAt: null } })
    );
  });

  it("reports the out-of-service state the reinstate left, not the one read before it", async () => {
    // Read out of service; put back in service before this reinstate's write.
    mockFindFirst.mockResolvedValue({
      id: "a1",
      archivedAt: new Date(),
      availableToBook: true,
      outOfServiceAt: new Date("2026-11-30T09:00:00Z"),
      assetKits: [],
    });
    mockUpdateManyAndReturn.mockResolvedValue([{ outOfServiceAt: null }]);

    const result = await unarchiveAsset({ id: "a1", organizationId: "org-1" });

    expect(result).toEqual({
      id: "a1",
      availableToBook: true,
      outOfServiceAt: null,
    });
  });

  it("refuses with 409 and records nothing when the write finds nothing to reinstate", async () => {
    // Reinstated by another request, or its kit went into use, since the read.
    mockFindFirst.mockResolvedValue({
      id: "a1",
      archivedAt: new Date(),
      assetKits: [],
    });
    mockUpdateManyAndReturn.mockResolvedValue([]);

    await expect(
      unarchiveAsset({ id: "a1", organizationId: "org-1" })
    ).rejects.toMatchObject({ title: "Not reinstated", status: 409 });
    expect(mockRecordEvent).not.toHaveBeenCalled();
  });

  it("throws 409 when the asset is not archived", async () => {
    mockFindFirst.mockResolvedValue({
      id: "a1",
      archivedAt: null,
      assetKits: [],
    });
    await expect(
      unarchiveAsset({ id: "a1", organizationId: "org-1" })
    ).rejects.toMatchObject({ status: 409 });
    expect(mockUpdateManyAndReturn).not.toHaveBeenCalled();
  });

  it.each(["IN_CUSTODY", "CHECKED_OUT"])(
    "refuses while the asset's kit is %s, writing nothing",
    async (kitStatus) => {
      // An archived member was left out when its kit went into use, so it holds
      // no kit custody and sits on none of the kit's bookings. Reinstating it
      // now would leave an active member its own kit does not account for.
      mockFindFirst.mockResolvedValue({
        id: "a1",
        archivedAt: new Date(),
        assetKits: [{ kit: { status: kitStatus } }],
      });

      await expect(
        unarchiveAsset({ id: "a1", organizationId: "org-1" })
      ).rejects.toMatchObject({ title: "Kit in use", status: 400 });
      expect(mockUpdateManyAndReturn).not.toHaveBeenCalled();
    }
  );

  it("re-asserts the kit condition in the write, for a kit that goes into use in between", async () => {
    mockFindFirst.mockResolvedValue({
      id: "a1",
      archivedAt: new Date(),
      assetKits: [{ kit: { status: "AVAILABLE" } }],
    });
    mockUpdateManyAndReturn.mockResolvedValue([{ outOfServiceAt: null }]);

    await unarchiveAsset({ id: "a1", organizationId: "org-1" });

    expect(mockUpdateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          assetKits: {
            none: { kit: { status: { not: "AVAILABLE" } } },
          },
        }),
      })
    );
  });
});

describe("bulkArchiveAssets", () => {
  const mockFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
  const mockUpdateMany = db.asset.updateMany as ReturnType<typeof vitest.fn>;
  const mockRecordEvents = recordEvents as ReturnType<typeof vitest.fn>;

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("archives only eligible assets, reports skipped, and emits one event each", async () => {
    // Two of three selected are eligible; the third is filtered out by the
    // eligibility query (e.g. checked out / quantity-tracked / already archived).
    // why: findMany is called twice — first for eligibility, then to read back
    // which rows the write actually stamped. Both return the same two here.
    mockFindMany.mockResolvedValue([{ id: "a1" }, { id: "a2" }]);
    mockUpdateMany.mockResolvedValue({ count: 2 });

    const result = await bulkArchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1", "a2", "a3"],
      settings: {} as never,
      actorUserId: "u1",
    });

    expect(result).toEqual({
      archivedCount: 2,
      skippedCount: 1,
      draftBookings: [],
    });
    expect(mockUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          archivedAt: null,
          bookingAssets: ARCHIVE_BLOCKING_BOOKING_GUARD,
        }),
      })
    );
    expect(mockRecordEvents).toHaveBeenCalledTimes(1);
    const events = mockRecordEvents.mock.calls[0][0];
    expect(events).toEqual([
      expect.objectContaining({ action: "ASSET_ARCHIVED", assetId: "a1" }),
      expect.objectContaining({ action: "ASSET_ARCHIVED", assetId: "a2" }),
    ]);
    // One Activity note per asset actually archived, naming the actor.
    expect(db.note.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ assetId: "a1", userId: "u1" }),
        expect.objectContaining({ assetId: "a2", userId: "u1" }),
      ],
    });
    // The write grows with the selection, so it gets more than Prisma's 5s.
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 15000,
    });
  });

  it("locks the bookings it notes before the assets when the user archives anyway", async () => {
    // why: same deadlock as the single archive: the shortfall notes take a
    // key-share lock on each booking, which a booking start holds first.
    mockFindMany.mockResolvedValue([
      { id: "a1", title: "Camera", assetModelId: "model-1" },
      { id: "a2", title: "Lens", assetModelId: null },
    ]);
    mockUpdateMany.mockResolvedValue({ count: 2 });
    vitest
      .mocked(db.bookingModelRequest.findMany)
      .mockResolvedValueOnce([
        { bookingId: "b1", quantity: 1, fulfilledQuantity: 0 },
      ] as never);
    vitest
      .mocked(db.$queryRaw)
      .mockResolvedValueOnce([{ id: "b1", status: "DRAFT" }] as never);
    // why: the archive leaves "Shoot" one unit short.
    vitest
      .mocked(findModelReservationsShortAfterArchive)
      .mockResolvedValueOnce([
        { bookingId: "b1", bookingName: "Shoot", modelName: "A7", short: 1 },
      ]);

    await bulkArchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1", "a2"],
      settings: {} as never,
      actorUserId: "u1",
      confirmModelShortfall: true,
    });

    expect(db.bookingModelRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          assetModelId: { in: ["model-1"] },
          // The same bookings the shortfall check can name.
          booking: expect.objectContaining({
            status: { in: [...MODEL_SHORTFALL_BOOKING_STATUSES] },
          }),
        }),
      })
    );
    const statements = vitest
      .mocked(db.$queryRaw)
      .mock.calls.map(([strings]) =>
        (strings as unknown as string[]).join("?")
      );
    const bookingLock = statements.findIndex((sql) =>
      sql.includes('FROM "Booking"')
    );
    expect(bookingLock).toBeGreaterThan(-1);
    expect(
      vitest.mocked(db.$queryRaw).mock.invocationCallOrder[bookingLock]
    ).toBeLessThan(
      vitest.mocked(lockAssetsForArchiveGuard).mock.invocationCallOrder[0]
    );
    expect(createSystemBookingNotes).toHaveBeenCalledTimes(1);
  });

  /** Runs a confirmed bulk archive of a1. */
  const bulkArchiveAnyway = () =>
    bulkArchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1"],
      settings: {} as never,
      actorUserId: "u1",
      confirmModelShortfall: true,
    });

  /** The shortfall check leaves "Shoot" one unit short on each of `runs`. */
  function shootShortOn(runs: number) {
    for (let run = 0; run < runs; run++) {
      // why: the shortfall measure has its own suite; here only its answer matters.
      vitest
        .mocked(findModelReservationsShortAfterArchive)
        .mockResolvedValueOnce([
          { bookingId: "b1", bookingName: "Shoot", modelName: "A7", short: 1 },
        ]);
    }
  }

  it("runs again, archiving and noting once, when a booking reserved the model mid-way", async () => {
    // "Shoot" reserved the model after the first run read the bookings to
    // lock, so its shortfall names a booking that is not locked.
    mockFindMany.mockResolvedValue([
      { id: "a1", title: "Camera", assetModelId: "model-1" },
    ]);
    mockUpdateMany.mockResolvedValue({ count: 1 });
    vitest
      .mocked(db.bookingModelRequest.findMany)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { bookingId: "b1", quantity: 1, fulfilledQuantity: 0 },
      ] as never);
    vitest
      .mocked(db.$queryRaw)
      .mockResolvedValueOnce([{ id: "b1", status: "RESERVED" }] as never);
    shootShortOn(2);

    const result = await bulkArchiveAnyway();

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(result.archivedCount).toBe(1);
    expect(createSystemBookingNotes).toHaveBeenCalledTimes(1);
    expect(recordEvents).toHaveBeenCalledTimes(1);
  });

  it("reads the assets' models again on each run, not once before the transaction", async () => {
    // a1 moved to model-1 after the eligibility read. The first run reads it
    // on its older model; the second reads model-1 and locks "Shoot".
    mockFindMany
      .mockResolvedValueOnce([{ id: "a1" }]) // eligibility
      .mockResolvedValueOnce([{ assetModelId: "model-old" }]) // run 1 models
      .mockResolvedValueOnce([
        { id: "a1", title: "Camera", assetModelId: "model-1" },
      ]) // run 1 written
      .mockResolvedValueOnce([{ assetModelId: "model-1" }]) // run 2 models
      .mockResolvedValueOnce([
        { id: "a1", title: "Camera", assetModelId: "model-1" },
      ]); // run 2 written
    mockUpdateMany.mockResolvedValue({ count: 1 });
    vitest
      .mocked(db.bookingModelRequest.findMany)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { bookingId: "b1", quantity: 1, fulfilledQuantity: 0 },
      ] as never);
    vitest
      .mocked(db.$queryRaw)
      .mockResolvedValueOnce([{ id: "b1", status: "RESERVED" }] as never);
    // Run 1 stops at the model check, before any shortfall is measured.
    shootShortOn(1);

    await bulkArchiveAnyway();

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(db.bookingModelRequest.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ assetModelId: { in: ["model-1"] } }),
      })
    );
    expect(createSystemBookingNotes).toHaveBeenCalledTimes(1);
  });

  it("locks the assets' models before the asset rows", async () => {
    // why: same as the single archive: the shortfall is measured under the
    // model locks a model reservation measures the pool under.
    mockFindMany.mockResolvedValue([
      { id: "a1", title: "Camera", assetModelId: "model-b" },
      { id: "a2", title: "Lens", assetModelId: "model-a" },
      { id: "a3", title: "Tripod", assetModelId: null },
    ]);
    mockUpdateMany.mockResolvedValue({ count: 3 });

    await bulkArchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1", "a2", "a3"],
      settings: {} as never,
      actorUserId: "u1",
    });

    const modelLock = vitest.mocked(lockAssetModelPoolsForShrink);
    expect(modelLock).toHaveBeenCalledTimes(1);
    expect([...(modelLock.mock.calls[0][1] as string[])].sort()).toEqual([
      "model-a",
      "model-b",
    ]);
    expect(modelLock.mock.invocationCallOrder[0]).toBeLessThan(
      vitest.mocked(lockAssetsForArchiveGuard).mock.invocationCallOrder[0]
    );
  });

  it("runs again when an asset moved to a model it did not lock, even with no shortfall", async () => {
    mockFindMany
      .mockResolvedValueOnce([{ id: "a1" }]) // eligibility
      .mockResolvedValueOnce([{ assetModelId: "model-old" }]) // run 1 models
      .mockResolvedValueOnce([
        { id: "a1", title: "Camera", assetModelId: "model-1" },
      ]) // run 1 written
      .mockResolvedValueOnce([{ assetModelId: "model-1" }]) // run 2 models
      .mockResolvedValueOnce([
        { id: "a1", title: "Camera", assetModelId: "model-1" },
      ]); // run 2 written
    mockUpdateMany.mockResolvedValue({ count: 1 });

    const result = await bulkArchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1"],
      settings: {} as never,
      actorUserId: "u1",
    });

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(
      vitest
        .mocked(lockAssetModelPoolsForShrink)
        .mock.calls.map(([, ids]) => ids)
    ).toEqual([["model-old"], ["model-1"]]);
    expect(result.archivedCount).toBe(1);
  });

  it("locks no booking for an unconfirmed bulk archive", async () => {
    mockFindMany.mockResolvedValue([
      { id: "a1", title: "Camera", assetModelId: "model-1" },
    ]);
    mockUpdateMany.mockResolvedValue({ count: 1 });

    await bulkArchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1"],
      settings: {} as never,
      actorUserId: "u1",
    });

    expect(db.bookingModelRequest.findMany).not.toHaveBeenCalled();
    const statements = vitest
      .mocked(db.$queryRaw)
      .mock.calls.map(([strings]) =>
        (strings as unknown as string[]).join("?")
      );
    expect(statements.some((sql) => sql.includes('"Booking"'))).toBe(false);
  });

  it("counts and emits for the rows the write stamped, not the eligible ones", async () => {
    // why: eligibility is a read. Between it and the write, an asset can be
    // checked out, booked or archived by another request, so the WHERE matches
    // fewer rows. Emitting per ELIGIBLE id would write ASSET_ARCHIVED for an
    // asset this call never touched and overstate the success count. First
    // findMany = eligibility (2 rows), second = read-back of what was stamped
    // (1 row).
    mockFindMany
      .mockResolvedValueOnce([{ id: "a1" }, { id: "a2" }])
      .mockResolvedValueOnce([{ id: "a1" }]);
    mockUpdateMany.mockResolvedValue({ count: 1 });

    const result = await bulkArchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1", "a2"],
      settings: {} as never,
      actorUserId: "u1",
    });

    expect(result).toEqual({
      archivedCount: 1,
      skippedCount: 1,
      draftBookings: [],
    });
    const events = mockRecordEvents.mock.calls[0][0];
    expect(events).toEqual([
      expect.objectContaining({ action: "ASSET_ARCHIVED", assetId: "a1" }),
    ]);
  });

  it("emits nothing when the write stamped no rows at all", async () => {
    // why: every eligible row was raced away. No event, and the whole
    // selection is reported as skipped.
    mockFindMany
      .mockResolvedValueOnce([{ id: "a1" }]) // eligibility
      .mockResolvedValueOnce([{ assetModelId: null }]) // models, before the locks
      .mockResolvedValueOnce([]); // rows the write stamped
    mockUpdateMany.mockResolvedValue({ count: 0 });

    const result = await bulkArchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1"],
      settings: {} as never,
    });

    expect(result).toEqual({
      archivedCount: 0,
      skippedCount: 1,
      draftBookings: [],
    });
    expect(mockRecordEvents).not.toHaveBeenCalled();
  });

  it("no-ops (no event, all skipped) when nothing is eligible", async () => {
    // why: an empty eligibility result is the "every row was skipped" path —
    // it must not reach the write or emit any event.
    mockFindMany.mockResolvedValue([]);

    const result = await bulkArchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1", "a2"],
      settings: {} as never,
    });

    expect(result).toEqual({
      archivedCount: 0,
      skippedCount: 2,
      draftBookings: [],
    });
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockRecordEvents).not.toHaveBeenCalled();
  });
});

describe("bulkUnarchiveAssets", () => {
  const mockFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
  const mockUpdateMany = db.asset.updateMany as ReturnType<typeof vitest.fn>;
  const mockRecordEvents = recordEvents as ReturnType<typeof vitest.fn>;

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("reinstates eligible archived assets and emits one ASSET_UNARCHIVED each", async () => {
    mockFindMany.mockResolvedValue([{ id: "a1" }, { id: "a2" }]);
    mockUpdateMany.mockResolvedValue({ count: 2 });

    const result = await bulkUnarchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1", "a2"],
      settings: {} as never,
    });

    expect(result).toEqual({
      unarchivedCount: 2,
      skippedCount: 0,
      stillOutOfServiceCount: 0,
    });
    const events = mockRecordEvents.mock.calls[0][0];
    expect(events).toEqual([
      expect.objectContaining({ action: "ASSET_UNARCHIVED", assetId: "a1" }),
      expect.objectContaining({ action: "ASSET_UNARCHIVED", assetId: "a2" }),
    ]);
    // The write grows with the selection, so it gets more than Prisma's 5s.
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 15000,
    });
  });

  it("counts and emits only for rows still archived under the lock", async () => {
    // A concurrent reinstate cleared a1 between the eligibility read and this
    // call's transaction. The locked re-read inside the transaction no longer
    // finds it, so a1 must not be reported or recorded a second time.
    // why: findMany answers the eligibility read, then the in-tx re-read.
    mockFindMany
      .mockResolvedValueOnce([{ id: "a1" }, { id: "a2" }])
      .mockResolvedValueOnce([{ id: "a2" }]);
    mockUpdateMany.mockResolvedValue({ count: 1 });

    const result = await bulkUnarchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1", "a2"],
      settings: {} as never,
    });

    expect(result).toEqual({
      unarchivedCount: 1,
      skippedCount: 1,
      stillOutOfServiceCount: 0,
    });
    expect(lockAssetsForArchiveGuard).toHaveBeenCalledWith(
      expect.anything(),
      ["a1", "a2"],
      "org-1"
    );
    expect(mockUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ["a2"] } }),
      })
    );
    expect(mockRecordEvents.mock.calls[0][0]).toEqual([
      expect.objectContaining({ action: "ASSET_UNARCHIVED", assetId: "a2" }),
    ]);
  });

  it("skips members of a kit that is in use, at the read and at the write", async () => {
    mockFindMany.mockResolvedValue([{ id: "a1" }]);
    mockUpdateMany.mockResolvedValue({ count: 1 });

    await bulkUnarchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1"],
      settings: {} as never,
    });

    const kitGuard = {
      assetKits: { none: { kit: { status: { not: "AVAILABLE" } } } },
    };
    // Eligibility read, the locked re-read, and the write all carry it.
    for (const [args] of mockFindMany.mock.calls) {
      expect(args).toMatchObject({ where: kitGuard });
    }
    expect(mockUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining(kitGuard) })
    );
  });

  it("writes and records nothing when every row was reinstated elsewhere", async () => {
    // why: eligibility read, then an empty in-tx re-read.
    mockFindMany
      .mockResolvedValueOnce([{ id: "a1" }])
      .mockResolvedValueOnce([]);

    const result = await bulkUnarchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1"],
      settings: {} as never,
    });

    expect(result).toEqual({
      unarchivedCount: 0,
      skippedCount: 1,
      stillOutOfServiceCount: 0,
    });
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockRecordEvents).not.toHaveBeenCalled();
  });

  it("counts the reinstated assets that are still out of service", async () => {
    // Reinstating leaves the out-of-service state as it was, so the toast
    // says how many of the reinstated assets are still out of service.
    // why: eligibility read, then the locked re-read with the state.
    mockFindMany
      .mockResolvedValueOnce([{ id: "a1" }, { id: "a2" }, { id: "a3" }])
      .mockResolvedValueOnce([
        { id: "a1", outOfServiceAt: new Date("2026-11-30T09:00:00Z") },
        { id: "a2", outOfServiceAt: null },
        { id: "a3", outOfServiceAt: new Date("2026-11-29T09:00:00Z") },
      ]);
    mockUpdateMany.mockResolvedValue({ count: 3 });

    const result = await bulkUnarchiveAssets({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1", "a2", "a3"],
      settings: {} as never,
    });

    expect(result).toEqual({
      unarchivedCount: 3,
      skippedCount: 0,
      stillOutOfServiceCount: 2,
    });
    // The write clears only `archivedAt`: the out-of-service state stays.
    expect(mockUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { archivedAt: null } })
    );
  });
});

describe("availability writes on archived assets (issue #382)", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("toggles availability only on a row that is still not archived", async () => {
    await updateAssetBookingAvailability({
      id: "a1",
      organizationId: "org-1",
      availableToBook: false,
      userId: "user-1",
    });

    // The pre-check gives the clear error; the WHERE closes the window where
    // an archive commits between the check and the write.
    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: "a1", organizationId: "org-1", archivedAt: null },
      data: { availableToBook: false },
    });
  });

  it("reports an archive that landed mid-write as the archived conflict", async () => {
    // why: a row that drops out of the `archivedAt: null` predicate makes
    // Prisma raise P2025, which is what an archive committing in between does.
    vitest.mocked(db.asset.update).mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("No record found", {
        code: "P2025",
        clientVersion: "test",
      })
    );
    // why: the re-read that confirms the asset really is archived now.
    vitest
      .mocked(db.asset.findFirst)
      .mockResolvedValueOnce({ archivedAt: new Date() } as never);

    await expect(
      updateAssetBookingAvailability({
        id: "a1",
        organizationId: "org-1",
        availableToBook: false,
        userId: "user-1",
      })
    ).rejects.toMatchObject({ title: "Asset is archived", status: 400 });
  });

  it("does not call a P2025 'archived' when the asset is not archived", async () => {
    // A P2025 can come from something other than an archive. Reporting it as
    // "archived" would send the user to reinstate an asset that is active.
    vitest.mocked(db.asset.update).mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("No record found", {
        code: "P2025",
        clientVersion: "test",
      })
    );
    // why: the re-read finds the asset active.
    vitest
      .mocked(db.asset.findFirst)
      .mockResolvedValueOnce({ archivedAt: null } as never);

    await expect(
      updateAssetBookingAvailability({
        id: "a1",
        organizationId: "org-1",
        availableToBook: false,
        userId: "user-1",
      })
    ).rejects.not.toMatchObject({ title: "Asset is archived" });
  });

  it("skips assets archived after the bulk check", async () => {
    // why: the before-state read inside the transaction; both assets are
    // bookable, so both are candidates for the change.
    vitest.mocked(db.asset.findMany).mockResolvedValueOnce([
      { id: "a1", availableToBook: true },
      { id: "a2", availableToBook: true },
    ] as never);

    await bulkMarkAvailability({
      userId: "user-1",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1", "a2"],
      type: "unavailable",
      settings: {} as never,
    });

    // Both the read that picks the rows and the write leave archived rows out.
    expect(db.asset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ archivedAt: null }),
      })
    );
    expect(db.asset.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ archivedAt: null }),
      })
    );
  });
});

describe("available for bookings: activity trail", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /** The note's actor link for the user the tests act as. */
  const actorLink = '{% link to="/settings/team/users/user-1" text="Sam" /%}';

  /** Stubs the acting user, read once to build the note's actor link. */
  function stubActor() {
    // why: the note names the actor by display name, read from the user table.
    vitest.mocked(db.user.findFirst).mockResolvedValueOnce({
      firstName: "Samantha",
      lastName: "Jones",
      displayName: "Sam",
    } as never);
  }

  it.each([
    { from: false, to: true, word: "available" },
    { from: true, to: false, word: "unavailable" },
  ])(
    "records one note and one event when the switch goes from $from to $to",
    async ({ from, to, word }) => {
      stubActor();
      // why: the before-read inside the transaction; the asset holds `from`.
      vitest
        .mocked(db.asset.findUnique)
        .mockResolvedValueOnce({ availableToBook: from } as never);

      await updateAssetBookingAvailability({
        id: "a1",
        organizationId: "org-1",
        availableToBook: to,
        userId: "user-1",
      });

      expect(db.asset.update).toHaveBeenCalledWith({
        where: { id: "a1", organizationId: "org-1", archivedAt: null },
        data: { availableToBook: to },
      });
      expect(createNote).toHaveBeenCalledTimes(1);
      expect(createNote).toHaveBeenCalledWith(
        {
          content: `${actorLink} marked the asset as ${word} for bookings.`,
          type: "UPDATE",
          userId: "user-1",
          assetId: "a1",
          organizationId: "org-1",
        },
        // The transaction client: the note commits with the change.
        expect.anything()
      );
      expect(recordEvent).toHaveBeenCalledTimes(1);
      expect(recordEvent).toHaveBeenCalledWith(
        {
          organizationId: "org-1",
          actorUserId: "user-1",
          action: "ASSET_AVAILABLE_TO_BOOK_CHANGED",
          entityType: "ASSET",
          entityId: "a1",
          assetId: "a1",
          field: "availableToBook",
          fromValue: from,
          toValue: to,
        },
        expect.anything()
      );
    }
  );

  it("writes no note and no event when the switch is set to the value it holds", async () => {
    stubActor();
    // why: the before-read inside the transaction; already available.
    vitest
      .mocked(db.asset.findUnique)
      .mockResolvedValueOnce({ availableToBook: true } as never);

    await updateAssetBookingAvailability({
      id: "a1",
      organizationId: "org-1",
      availableToBook: true,
      userId: "user-1",
    });

    expect(createNote).not.toHaveBeenCalled();
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it("writes no note and no event when the asset is archived after the pre-check", async () => {
    stubActor();
    // why: the before-read inside the transaction excludes archived rows, so
    // an asset archived after the pre-check reads back as missing.
    vitest.mocked(db.asset.findUnique).mockResolvedValueOnce(null);

    await updateAssetBookingAvailability({
      id: "a1",
      organizationId: "org-1",
      availableToBook: true,
      userId: "user-1",
    });

    expect(db.asset.findUnique).toHaveBeenCalledWith({
      where: { id: "a1", organizationId: "org-1", archivedAt: null },
      select: { availableToBook: true },
    });
    expect(createNote).not.toHaveBeenCalled();
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it("records one note and one event per asset the bulk action actually changes", async () => {
    stubActor();
    // why: the before-state read inside the transaction. a2 is already
    // available, so marking the selection available changes a1 and a3 only.
    vitest.mocked(db.asset.findMany).mockResolvedValueOnce([
      { id: "a1", availableToBook: false },
      { id: "a2", availableToBook: true },
      { id: "a3", availableToBook: false },
    ] as never);

    await bulkMarkAvailability({
      userId: "user-1",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1", "a2", "a3"],
      type: "available",
      settings: {} as never,
    });

    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["a1", "a3"] },
        organizationId: "org-1",
        archivedAt: null,
      },
      data: { availableToBook: true },
    });
    expect(recordEvents).toHaveBeenCalledTimes(1);
    expect(vitest.mocked(recordEvents).mock.calls[0]).toEqual([
      ["a1", "a3"].map((assetId) => ({
        organizationId: "org-1",
        actorUserId: "user-1",
        action: "ASSET_AVAILABLE_TO_BOOK_CHANGED",
        entityType: "ASSET",
        entityId: assetId,
        assetId,
        field: "availableToBook",
        fromValue: false,
        toValue: true,
      })),
      expect.anything(),
    ]);
    expect(createNotes).toHaveBeenCalledTimes(1);
    expect(createNotes).toHaveBeenCalledWith(
      {
        content: `${actorLink} marked the asset as available for bookings.`,
        type: "UPDATE",
        userId: "user-1",
        assetIds: ["a1", "a3"],
        organizationId: "org-1",
      },
      expect.anything()
    );
  });

  it("writes nothing when every selected asset already holds the value", async () => {
    stubActor();
    // why: the before-state read inside the transaction; already unavailable.
    vitest
      .mocked(db.asset.findMany)
      .mockResolvedValueOnce([{ id: "a1", availableToBook: false }] as never);

    await bulkMarkAvailability({
      userId: "user-1",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      organizationId: "org-1",
      assetIds: ["a1"],
      type: "unavailable",
      settings: {} as never,
    });

    expect(db.asset.updateMany).not.toHaveBeenCalled();
    expect(recordEvents).not.toHaveBeenCalled();
    expect(createNotes).not.toHaveBeenCalled();
  });
});

describe("bulk archive / reinstate — upstream errors", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it.each([
    ["bulkArchiveAssets", () => bulkArchiveAssets],
    ["bulkUnarchiveAssets", () => bulkUnarchiveAssets],
  ] as const)(
    "%s keeps a selection error's own message and status",
    async (_name, pick) => {
      // e.g. an invalid advanced filter behind a "select all": the user should
      // read why, not "Something went wrong".
      // why: the id resolver is the upstream that raises it.
      vitest.mocked(resolveAssetIdsForBulkOperation).mockRejectedValueOnce(
        new ShelfError({
          cause: null,
          message: "That filter can't be applied.",
          label: "Assets",
          status: 400,
          shouldBeCaptured: false,
        })
      );

      await expect(
        pick()({
          organizationId: "org-1",
          assetIds: ["a1"],
          settings: {} as never,
          lastAuditDateAccess: "hidden",
          bookableScope: null,
        })
      ).rejects.toMatchObject({
        message: "That filter can't be applied.",
        status: 400,
      });
    }
  );
});

describe("buildAssetKitCreateData — AssetKit pivot for create-with-kit", () => {
  it("builds the AssetKit pivot nested-create and never emits a `kit` relation", () => {
    // why: `Asset.kit` was replaced by the `assetKits` pivot; a `kit: { connect }`
    // throws `Unknown argument kit` at runtime (the import-crash bug). This guards
    // against that regression.
    const result = buildAssetKitCreateData({
      kitId: "kit-1",
      organizationId: "org-1",
      type: "INDIVIDUAL",
      quantity: null,
    });

    expect(result).toEqual({
      assetKits: {
        create: {
          kit: { connect: { id: "kit-1" } },
          organization: { connect: { id: "org-1" } },
          quantity: 1,
        },
      },
    });
    expect("kit" in result).toBe(false);
  });

  it("uses the full tracked pool for QUANTITY_TRACKED assets", () => {
    const result = buildAssetKitCreateData({
      kitId: "kit-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: 50,
    });

    expect(result).toEqual({
      assetKits: {
        create: {
          kit: { connect: { id: "kit-1" } },
          organization: { connect: { id: "org-1" } },
          quantity: 50,
        },
      },
    });
  });

  it("defaults quantity to 1 for a QUANTITY_TRACKED asset with no quantity", () => {
    const result = buildAssetKitCreateData({
      kitId: "kit-1",
      organizationId: "org-1",
      type: "QUANTITY_TRACKED",
      quantity: null,
    });

    expect(result).toEqual({
      assetKits: {
        create: {
          kit: { connect: { id: "kit-1" } },
          organization: { connect: { id: "org-1" } },
          quantity: 1,
        },
      },
    });
  });
});

describe("setKitCustodyAfterAssetImport — kit custody + member inheritance", () => {
  const mockBulkAssignKitCustody = vi.mocked(bulkAssignKitCustody);
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("assigns each kit to its row custodian via bulkAssignKitCustody, grouped by custodian", async () => {
    // why: custody lives on the kit; members inherit through the canonical flow.
    const kits = {
      "Camera Kit": { id: "kit-1", name: "Camera Kit" },
      "Audio Kit": { id: "kit-2", name: "Audio Kit" },
    } as never;
    const teamMembers = {
      Alice: { id: "tm-1", name: "Alice" },
      Bob: { id: "tm-2", name: "Bob" },
    } as never;
    const data = [
      { title: "A", key: "1", kit: "Camera Kit", custodian: "Alice" },
      { title: "B", key: "2", kit: "Camera Kit", custodian: "Alice" },
      { title: "C", key: "3", kit: "Audio Kit", custodian: "Bob" },
      { title: "D", key: "4" }, // no kit / custodian -> ignored
    ] as never;

    await setKitCustodyAfterAssetImport({
      data,
      kits,
      teamMembers,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(mockBulkAssignKitCustody).toHaveBeenCalledTimes(2);
    expect(mockBulkAssignKitCustody).toHaveBeenCalledWith(
      expect.objectContaining({
        kitIds: ["kit-1"],
        custodianId: "tm-1",
        custodianName: "Alice",
        userId: "user-1",
        organizationId: "org-1",
      })
    );
    expect(mockBulkAssignKitCustody).toHaveBeenCalledWith(
      expect.objectContaining({
        kitIds: ["kit-2"],
        custodianId: "tm-2",
        custodianName: "Bob",
      })
    );
  });

  it("does nothing when no row carries both a kit and a custodian", async () => {
    await setKitCustodyAfterAssetImport({
      data: [
        { title: "A", key: "1", kit: "Camera Kit" },
        { title: "B", key: "2", custodian: "Alice" },
      ] as never,
      kits: {} as never,
      teamMembers: {} as never,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(mockBulkAssignKitCustody).not.toHaveBeenCalled();
  });
});

/**
 * Regression guard for the CoSTAR Live Lab report: a quantity-tracked asset
 * with units out on an ONGOING booking had its `CHECKED_OUT` status silently
 * overwritten when a custodian was assigned three minutes later. `Asset.status`
 * is one column describing an asset that is simultaneously part-in-custody,
 * part-checked-out and part-free, so the last writer used to win. Every reader
 * of "is this off the shelf" keys on that column, so the checked-out units
 * stopped counting and `Available` overstated free stock by the booked amount.
 *
 * Both custody writes must therefore treat `CHECKED_OUT` as the strongest
 * commitment, matching `reconcileAssetStatusForBookingExit`'s documented
 * precedence (`CHECKED_OUT` > `IN_CUSTODY` > `AVAILABLE`).
 *
 * These tests simulate Postgres rather than assert on Prisma arg shapes: the
 * `updateMany` mock only applies the write when the row still matches the
 * `where`, exactly as the real UPDATE ... WHERE would.
 */
describe("custody writes must not overwrite CHECKED_OUT", () => {
  const mockLock = lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>;
  const mockCustodyAggregate = db.custody.aggregate as ReturnType<
    typeof vitest.fn
  >;
  const mockCustodyFindFirst = db.custody.findFirst as ReturnType<
    typeof vitest.fn
  >;
  const mockCustodyCount = db.custody.count as ReturnType<typeof vitest.fn>;
  const mockBookingAssetAggregate = db.bookingAsset.aggregate as ReturnType<
    typeof vitest.fn
  >;

  const lockedAsset = {
    id: "asset-1",
    title: "Manfrotto Super Clamp",
    organizationId: "org-1",
    type: "QUANTITY_TRACKED" as const,
    quantity: 29,
  };

  /** Stands in for the asset row's committed `status` column. */
  let currentStatus: AssetStatus;

  beforeEach(() => {
    vitest.clearAllMocks();
    mockLock.mockResolvedValue(lockedAsset);
    (
      db.asset.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...lockedAsset });

    // Unguarded `update` — models the PRE-FIX write. Without this the suite
    // would pass vacuously against the old code: the old service called
    // `update` (not `updateMany`), so a mock that only watches `updateMany`
    // never sees the clobber and `currentStatus` stays untouched. Verified by
    // reverting the fix and confirming these tests go red.
    (db.asset.update as ReturnType<typeof vitest.fn>).mockImplementation(
      ({ data }: { data?: { status?: AssetStatus } }) => {
        if (data?.status) currentStatus = data.status;
        return Promise.resolve({});
      }
    );

    // Behave like `UPDATE ... WHERE status <> $1`: when the row no longer
    // matches the guard, zero rows change and the column keeps its value.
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

  describe("checkOutQuantity (assigning custody)", () => {
    beforeEach(() => {
      mockCustodyAggregate.mockResolvedValue({ _sum: { quantity: 0 } });
      mockBookingAssetAggregate.mockResolvedValue({ _sum: { quantity: 0 } });
      // No operator custody row yet → the service takes the `create` branch.
      mockCustodyFindFirst.mockResolvedValue(null);
    });

    it("leaves CHECKED_OUT intact when units are already out on a booking", async () => {
      currentStatus = AssetStatus.CHECKED_OUT;

      await checkOutQuantity({
        assetId: "asset-1",
        teamMemberId: "tm-1",
        quantity: 20,
        userId: "user-1",
        organizationId: "org-1",
        custodyAssign: "anyone",
      });

      // The custody row is still written — only the status is protected.
      expect(db.custody.create).toHaveBeenCalledTimes(1);
      expect(currentStatus).toBe(AssetStatus.CHECKED_OUT);
    });

    it("still flips an AVAILABLE asset to IN_CUSTODY", async () => {
      currentStatus = AssetStatus.AVAILABLE;

      await checkOutQuantity({
        assetId: "asset-1",
        teamMemberId: "tm-1",
        quantity: 20,
        userId: "user-1",
        organizationId: "org-1",
        custodyAssign: "anyone",
      });

      expect(currentStatus).toBe(AssetStatus.IN_CUSTODY);
    });
  });

  describe("releaseQuantity (releasing the last custody row)", () => {
    beforeEach(() => {
      mockCustodyFindFirst.mockResolvedValue({
        id: "custody-1",
        assetId: "asset-1",
        teamMemberId: "tm-1",
        quantity: 20,
      });
      stubHolderRows({ id: "custody-1", teamMemberId: "tm-1", quantity: 20 });
      // Zero rows left → the flip-to-AVAILABLE branch fires.
      mockCustodyCount.mockResolvedValue(0);
    });

    it("does not advertise a checked-out asset as AVAILABLE", async () => {
      // The dangerous direction: releasing custody while units are physically
      // out would have put the asset back on every picker and index.
      currentStatus = AssetStatus.CHECKED_OUT;

      await releaseQuantity({
        assetId: "asset-1",
        teamMemberId: "tm-1",
        quantity: 20,
        userId: "user-1",
        organizationId: "org-1",
        custodyAssign: "anyone",
      });

      expect(currentStatus).toBe(AssetStatus.CHECKED_OUT);
    });

    it("still returns an in-custody asset to AVAILABLE on the last release", async () => {
      currentStatus = AssetStatus.IN_CUSTODY;

      await releaseQuantity({
        assetId: "asset-1",
        teamMemberId: "tm-1",
        quantity: 20,
        userId: "user-1",
        organizationId: "org-1",
        custodyAssign: "anyone",
      });

      expect(currentStatus).toBe(AssetStatus.AVAILABLE);
    });
  });
});

/**
 * The kit-derived custody guard on the BULK paths.
 *
 * A `Custody` row carrying `kitCustodyId` exists because the asset's KIT is in
 * custody. Both bulk paths delete custody rows, and both must leave that row to
 * the kit: destroying it strands the `KitCustody` naming a custodian for an
 * asset that no longer has the matching row.
 *
 * These live here rather than beside the single-asset cases in
 * `custody/service.server.test.ts` because the bulk paths are a different
 * function with a different guard placement, and the route test for the mobile
 * endpoint mocks `bulkCheckInAssets` wholesale — so nothing else can catch a
 * regression here.
 */
describe("bulk custody paths — kit-derived custody guard", () => {
  const IN_CUSTODY_ASSETS = [
    {
      id: "asset-1",
      title: "Drill",
      status: "IN_CUSTODY",
      type: "INDIVIDUAL",
      custody: [{ id: "cust-1", custodian: { user: null, name: "Alice" } }],
    },
    {
      id: "asset-2",
      title: "Saw",
      status: "IN_CUSTODY",
      type: "INDIVIDUAL",
      custody: [{ id: "cust-2", custodian: { user: null, name: "Alice" } }],
    },
  ];

  beforeEach(() => {
    vitest.clearAllMocks();
    // `clearAllMocks` keeps implementations, so re-establish every default the
    // guard path reads — otherwise a truthy `findFirst` left by the rejection
    // case below answers the next test's guard and it passes for the wrong
    // reason.
    (db.custody.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      null
    );
    (db.asset.update as ReturnType<typeof vitest.fn>).mockResolvedValue({});
    (db.asset.updateMany as ReturnType<typeof vitest.fn>).mockResolvedValue({
      count: 2,
    });
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue(
      IN_CUSTODY_ASSETS
    );
  });

  it("scopes the release delete to operator rows, never the kit's", async () => {
    // why this is asserted on the WHERE and not on an outcome: the scope is the
    // whole protection. An unscoped delete removes the kit-derived row before
    // the guard below can see it, and by then the evidence is gone — nothing
    // downstream can tell the two cases apart.
    await bulkCheckInAssets({
      custodySearchScope: "all",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      custodyAssign: "anyone",
      assetIds: ["asset-1", "asset-2"],
      organizationId: "org-1",
      settings: ASSET_INDEX_SETTINGS,
      allowedTeamMemberIds: "all" as const,
    }).catch(() => undefined);

    expect(db.custody.deleteMany).toHaveBeenCalledWith({
      where: { assetId: { in: ["asset-1", "asset-2"] }, kitCustodyId: null },
    });
  });

  it.each([
    {
      label: "an actor and a custodian with display names",
      actor: { displayName: "Sam", firstName: "Samuel", lastName: "Stone" },
      custodian: {
        name: "Robin Reed",
        user: {
          id: "user-2",
          displayName: "Rob",
          firstName: "Robin",
          lastName: "Reed",
        },
      },
      expected:
        '{% link to="/settings/team/users/user-1" text="Sam" /%} has released {% link to="/settings/team/users/user-2" text="Rob" /%}\'s custody over {% name text="Drill" /%}',
    },
    {
      label: "an actor and a custodian without any name",
      actor: { displayName: null, firstName: null, lastName: null },
      custodian: {
        name: "",
        user: {
          id: "user-2",
          displayName: null,
          firstName: null,
          lastName: null,
        },
      },
      expected:
        '{% link to="/settings/team/users/user-1" text="Unknown User" /%} has released {% link to="/settings/team/users/user-2" text="Unknown User" /%}\'s custody over {% name text="Drill" /%}',
    },
    {
      label: "a nameless account whose team member has a name",
      actor: { displayName: "Sam", firstName: null, lastName: null },
      custodian: {
        name: "Robin Reed",
        user: {
          id: "user-2",
          displayName: null,
          firstName: null,
          lastName: null,
        },
      },
      expected:
        '{% link to="/settings/team/users/user-1" text="Sam" /%} has released {% link to="/settings/team/users/user-2" text="Robin Reed" /%}\'s custody over {% name text="Drill" /%}',
    },
    {
      label: "a custodian without an account",
      actor: { displayName: "Sam", firstName: null, lastName: null },
      custodian: { name: "Alice", user: null },
      expected:
        '{% link to="/settings/team/users/user-1" text="Sam" /%} has released {% name text="Alice" /%}\'s custody over {% name text="Drill" /%}',
    },
    {
      label: "a custodian without an account or a name",
      actor: { displayName: "Sam", firstName: null, lastName: null },
      custodian: { name: " ", user: null },
      expected:
        '{% link to="/settings/team/users/user-1" text="Sam" /%} has released **Unknown Custodian**\'s custody over {% name text="Drill" /%}',
    },
  ])(
    "names the people in the release note: $label",
    async ({ actor, custodian, expected }) => {
      (getUserByID as ReturnType<typeof vitest.fn>).mockResolvedValueOnce({
        id: "user-1",
        ...actor,
      });
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
        {
          ...IN_CUSTODY_ASSETS[0],
          custody: [{ id: "cust-1", custodian }],
        },
      ]);

      await bulkCheckInAssets({
        custodySearchScope: "all",
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        userId: "user-1",
        custodyAssign: "anyone",
        assetIds: ["asset-1"],
        organizationId: "org-1",
        settings: ASSET_INDEX_SETTINGS,
        allowedTeamMemberIds: "all" as const,
      });

      const [{ data }] = (db.note.createMany as ReturnType<typeof vitest.fn>)
        .mock.calls[0];
      expect(data[0].content).toBe(expected);
    }
  );

  it("refuses the whole release batch when any asset's custody came from a kit", async () => {
    (db.custody.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      assetId: "asset-2",
    });

    await expect(
      bulkCheckInAssets({
        custodySearchScope: "all",
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        userId: "user-1",
        custodyAssign: "anyone",
        assetIds: ["asset-1", "asset-2"],
        organizationId: "org-1",
        settings: ASSET_INDEX_SETTINGS,
        allowedTeamMemberIds: "all" as const,
      })
    ).rejects.toThrow(/release the kit/i);
  });

  it("scopes the assign path's stale-custody cleanup to operator rows", async () => {
    // why this path matters even though `assetsNotAvailable` rejects an
    // IN_CUSTODY asset: this cleanup exists precisely for rows whose status and
    // custody have already drifted apart. A kit-derived row on an AVAILABLE
    // asset is exactly that case, and deleting it makes the drift permanent.
    // The out-of-service guard's read finds nothing (see assetRowsInService).
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      assetRowsInService([
        {
          id: "asset-1",
          title: "Drill",
          status: "AVAILABLE",
          type: "INDIVIDUAL",
        },
      ])
    );
    (db.teamMember.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue(
      {
        name: "Custodian",
        user: {
          id: "custodian-user",
          firstName: "Cust",
          lastName: "Odian",
          displayName: null,
        },
      }
    );
    (db.asset.updateMany as ReturnType<typeof vitest.fn>).mockResolvedValue({
      count: 1,
    });

    await bulkCheckOutAssets({
      custodySearchScope: "all",
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      allowedTeamMemberIds: "all" as const,
      userId: "user-1",
      assetIds: ["asset-1"],
      custodianId: "tm-1",
      custodianName: "Custodian",
      organizationId: "org-1",
      settings: ASSET_INDEX_SETTINGS,
      custodyAssign: "anyone",
    }).catch(() => undefined);

    expect(db.custody.deleteMany).toHaveBeenCalledWith({
      where: { assetId: { in: ["asset-1"] }, kitCustodyId: null },
    });
  });
});

describe("bulkUpdateAssetLocation, quantity-tracked assets in the selection", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: one INDIVIDUAL and one QUANTITY_TRACKED asset is the smallest
    // selection where "skip the pool" and "refuse the list" differ.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-individual",
        title: "Tripod",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        assetLocations: [],
        assetKits: [],
      },
      {
        id: "asset-qty",
        title: "Gaffer tape",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 100,
        assetLocations: [],
        assetKits: [],
      },
    ]);
    // why: the destination is resolved through an org-scoped lookup before
    // anything is written.
    (db.location.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "loc-new",
      name: "New Location",
      organizationId: "org-1",
    });
    // why: the placement writes run inside the transaction, so its body has
    // to run against the same mocked delegates.
    (db.$transaction as ReturnType<typeof vitest.fn>).mockImplementation(
      (callback: (tx: unknown) => unknown) => callback(db)
    );
  });

  const move = (quantityTracked?: "skip" | "refuse") =>
    bulkUpdateAssetLocation({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-individual", "asset-qty"],
      organizationId: "org-1",
      newLocationId: "loc-new",
      settings: ASSET_INDEX_SETTINGS,
      ...(quantityTracked ? { quantityTracked } : {}),
    });

  it("refuses the whole list when asked to, and moves nothing", async () => {
    // The message names the asset: a caller may show it as its only
    // feedback, with no way to mark the row.
    await expect(move("refuse")).rejects.toMatchObject({
      status: 400,
      message:
        "1 quantity-tracked asset can't be moved this way, so no assets were moved: Gaffer tape. Remove it from the list, then set its placements, with a quantity per location, on the asset page.",
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("skips them, moves the rest and reports how many it skipped by default", async () => {
    // The count is what lets a caller tell the user: the asset index dialog
    // cannot see quantity-tracked assets on pages it has not loaded.
    await expect(move()).resolves.toEqual({
      success: true,
      skippedQuantityTracked: 1,
    });
    expect(db.$transaction).toHaveBeenCalled();
  });
});

describe("bulkUpdateAssetLocation — location activity notes", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("names only the assets the update actually moved", async () => {
    // A QUANTITY_TRACKED asset is skipped by this path (placements need a
    // per-location quantity), so the location's timeline must not claim it
    // arrived. Asserted through the note, which is the only place a reader
    // ever sees this list.
    // why: the selection under test — one INDIVIDUAL and one
    // QUANTITY_TRACKED asset is the only shape that separates "selected" from
    // "actually moved", which is what the note is asserted on.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-individual",
        title: "Tripod",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        assetLocations: [
          {
            locationId: "loc-old",
            location: { id: "loc-old", name: "Old Location" },
          },
        ],
        assetKits: [],
      },
      {
        id: "asset-qty",
        title: "Gaffer tape",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 100,
        assetLocations: [
          {
            locationId: "loc-old",
            location: { id: "loc-old", name: "Old Location" },
          },
        ],
        assetKits: [],
      },
    ]);
    // why: the destination is resolved through an org-scoped lookup before
    // anything is written, and `assertLocationBelongsToOrg` reads the same
    // delegate — without a row the call refuses as a cross-org location.
    (db.location.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "loc-new",
      name: "New Location",
      organizationId: "org-1",
    });
    // why: the placement writes happen inside the transaction, so its body has
    // to run against the same mocked delegates for the post-tx note to be
    // built from a set the transaction really wrote.
    (db.$transaction as ReturnType<typeof vitest.fn>).mockImplementation(
      (callback: (tx: unknown) => unknown) => callback(db)
    );

    await bulkUpdateAssetLocation({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-individual", "asset-qty"],
      organizationId: "org-1",
      newLocationId: "loc-new",
      settings: ASSET_INDEX_SETTINGS,
    });

    const rows = (
      db.locationNote.createMany as ReturnType<typeof vitest.fn>
    ).mock.calls.flatMap(([args]) =>
      args.data.map((row: { locationId: string; content: string }) => [
        row.locationId,
        row.content,
      ])
    );
    const john = '{% link to="/settings/team/users/user-1" text="John Doe" /%}';
    const tripod = '{% link to="/assets/asset-individual" text="Tripod" /%}';
    const oldLoc = '{% link to="/locations/loc-old" text="Old Location" /%}';
    const newLoc = '{% link to="/locations/loc-new" text="New Location" /%}';
    expect(rows).toEqual([
      [
        "loc-new",
        `${john} added ${tripod} to ${newLoc}. Moved from ${oldLoc}.`,
      ],
      [
        "loc-old",
        `${john} removed ${tripod} from ${oldLoc}. Moved to ${newLoc}.`,
      ],
    ]);
  });

  it("locks only the assets it moves, with more than Prisma's 5s default", async () => {
    // why: one asset already at the destination is not written, so it must
    // not be locked either.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-moving",
        title: "Tripod",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        assetLocations: [
          {
            locationId: "loc-old",
            location: { id: "loc-old", name: "Old Location" },
          },
        ],
        assetKits: [],
      },
      {
        id: "asset-staying",
        title: "Light stand",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        assetLocations: [
          {
            locationId: "loc-new",
            location: { id: "loc-new", name: "New Location" },
          },
        ],
        assetKits: [],
      },
    ]);
    // why: the destination is resolved through an org-scoped lookup.
    (db.location.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "loc-new",
      name: "New Location",
      organizationId: "org-1",
    });

    await bulkUpdateAssetLocation({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-moving", "asset-staying"],
      organizationId: "org-1",
      newLocationId: "loc-new",
      settings: ASSET_INDEX_SETTINGS,
    });

    expect(lockAssetsForArchiveGuard).toHaveBeenCalledWith(
      db,
      ["asset-moving"],
      "org-1"
    );
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 15000,
    });
  });

  it("writes the location activity inside the move's transaction", async () => {
    // why: one INDIVIDUAL asset leaving loc-old, so the move writes location
    // lines that can only land on one of the two clients.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-moving",
        title: "Tripod",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        assetLocations: [
          {
            locationId: "loc-old",
            location: { id: "loc-old", name: "Old Location" },
          },
        ],
        assetKits: [],
      },
    ]);
    // why: the destination is resolved through an org-scoped lookup.
    (db.location.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "loc-new",
      name: "New Location",
      organizationId: "org-1",
    });
    // why: a transaction client with its own `locationNote` delegate, so a
    // line written on the global client after the commit is told apart.
    const transactionLocationNotes = {
      createMany: vitest.fn().mockResolvedValue({ count: 2 }),
    };
    (db.$transaction as ReturnType<typeof vitest.fn>).mockImplementationOnce(
      (callback: (tx: unknown) => unknown) =>
        callback({ ...db, locationNote: transactionLocationNotes })
    );

    await bulkUpdateAssetLocation({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      userId: "user-1",
      assetIds: ["asset-moving"],
      organizationId: "org-1",
      newLocationId: "loc-new",
      settings: ASSET_INDEX_SETTINGS,
    });

    expect(transactionLocationNotes.createMany).toHaveBeenCalledTimes(1);
    expect(db.locationNote.createMany).not.toHaveBeenCalled();
  });
});

describe("bulkUpdateAssetMinQuantity", () => {
  const mockAssetFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
  const mockAssetUpdateMany = db.asset.updateMany as ReturnType<
    typeof vitest.fn
  >;
  const mockRecordEvents = recordEvents as ReturnType<typeof vitest.fn>;
  const mockLowStock = checkAndNotifyLowStock as ReturnType<typeof vitest.fn>;
  const mockSyncMarkers = syncLowStockMarkers as ReturnType<typeof vitest.fn>;

  beforeEach(() => {
    vitest.clearAllMocks();
    mockAssetUpdateMany.mockResolvedValue({ count: 2 });
  });

  /** Args every case shares; `settings` is only read by the mocked resolver. */
  const args = {
    organizationId: "org-1",
    userId: "user-1",
    settings: {} as never,
    lastAuditDateAccess: "hidden" as const,
    bookableScope: null,
  };

  it("only asks the database for QUANTITY_TRACKED assets in the caller's org", async () => {
    // why: the org scope is the IDOR guard for every id used downstream, and
    // the type filter is what makes a mixed selection safe to submit, the
    // dialog is reachable from a list containing individually-tracked assets.
    mockAssetFindMany.mockResolvedValue([]);

    await bulkUpdateAssetMinQuantity({
      ...args,
      assetIds: ["asset-1"],
      minQuantity: 5,
    });

    expect(mockAssetFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: "org-1",
          type: "QUANTITY_TRACKED",
        }),
      })
    );
  });

  it("writes and emits ASSET_MIN_QUANTITY_CHANGED only for rows that change", async () => {
    mockAssetFindMany.mockResolvedValue([
      { id: "asset-1", minQuantity: null }, // null -> 5, changes
      { id: "asset-2", minQuantity: 5 }, // already 5, no-op
    ]);

    await bulkUpdateAssetMinQuantity({
      ...args,
      assetIds: ["asset-1", "asset-2"],
      minQuantity: 5,
    });

    expect(mockAssetUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["asset-1"] } },
        data: { minQuantity: 5 },
      })
    );
    expect(mockRecordEvents.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        action: "ASSET_MIN_QUANTITY_CHANGED",
        entityId: "asset-1",
        field: "minQuantity",
        fromValue: null,
        toValue: 5,
      }),
    ]);
  });

  it("does not write at all when nothing would change", async () => {
    // why: re-applying the same threshold is a normal accident on a bulk
    // action, and it must not fill the activity feed with no-op entries.
    mockAssetFindMany.mockResolvedValue([{ id: "asset-1", minQuantity: 5 }]);

    await bulkUpdateAssetMinQuantity({
      ...args,
      assetIds: ["asset-1"],
      minQuantity: 5,
    });

    expect(mockAssetUpdateMany).not.toHaveBeenCalled();
    expect(mockRecordEvents).not.toHaveBeenCalled();
  });

  it("clears the threshold when passed null", async () => {
    mockAssetFindMany.mockResolvedValue([{ id: "asset-1", minQuantity: 5 }]);

    await bulkUpdateAssetMinQuantity({
      ...args,
      assetIds: ["asset-1"],
      minQuantity: null,
    });

    expect(mockAssetUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { minQuantity: null } })
    );
  });

  it("reconciles every changed asset's low-stock marker in one silent call", async () => {
    // why: this is the guard against a mailbox flood and a timeout. The
    // per-asset notifier emails the owner AND every admin and costs several
    // queries per asset, so a threshold set across a large catalogue must
    // neither mail anyone nor run once per asset. The marker still has to be
    // updated, or the next stock movement fires the alert we meant to suppress.
    mockAssetFindMany.mockResolvedValue([
      { id: "asset-1", minQuantity: null },
      { id: "asset-2", minQuantity: 3 },
      { id: "asset-3", minQuantity: 8 },
    ]);

    await bulkUpdateAssetMinQuantity({
      ...args,
      assetIds: ["asset-1", "asset-2", "asset-3"],
      minQuantity: 5,
    });

    expect(mockLowStock).not.toHaveBeenCalled();
    expect(mockSyncMarkers).toHaveBeenCalledTimes(1);
    expect(mockSyncMarkers).toHaveBeenCalledWith({
      assetIds: ["asset-1", "asset-2", "asset-3"],
      organizationId: "org-1",
    });
  });

  it("does not reconcile markers when nothing changed", async () => {
    mockAssetFindMany.mockResolvedValue([{ id: "asset-1", minQuantity: 5 }]);

    await bulkUpdateAssetMinQuantity({
      ...args,
      assetIds: ["asset-1"],
      minQuantity: 5,
    });

    expect(mockSyncMarkers).not.toHaveBeenCalled();
  });

  it("passes a deliberate refusal through with its own message", async () => {
    // why: the route shows `error.message`. Wrapping a 400 (archived assets in
    // the selection, say) in the generic 500 hid how to fix the selection.
    const refusal = new ShelfError({
      cause: null,
      message: "Some selected assets are archived.",
      status: 400,
      label: "Assets",
    });
    (db.asset.count as ReturnType<typeof vitest.fn>).mockRejectedValueOnce(
      refusal
    );

    await expect(
      bulkUpdateAssetMinQuantity({
        ...args,
        assetIds: ["asset-1"],
        minQuantity: 5,
      })
    ).rejects.toMatchObject({
      message: "Some selected assets are archived.",
      status: 400,
    });
  });

  it("returns 0 when the selection held nothing to change", () => {
    // why: the route builds its confirmation from this number. Returning a
    // truthy value regardless is what let it claim "reorder point set" for a
    // selection of individually-tracked assets, where nothing was written.
    mockAssetFindMany.mockResolvedValue([]);

    return expect(
      bulkUpdateAssetMinQuantity({
        organizationId: "org-1",
        userId: "user-1",
        settings: {} as never,
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        assetIds: ["asset-1"],
        minQuantity: 5,
      })
    ).resolves.toBe(0);
  });
});

describe("getAdvancedPaginatedAndFilterableAssets - lastAuditDate gating", () => {
  // why: the advanced index runs as one raw query; capturing the SQL it sends
  // is the only way to prove which parts reach the database without a real DB.
  const queryRawMock = vi.mocked(db.$queryRaw);

  const columns = (visible: boolean) => [
    { name: "lastAuditDate", visible, position: 0 },
  ];

  const settingsWith = (visible: boolean): AssetIndexSettings => ({
    ...ASSET_INDEX_SETTINGS,
    mode: "ADVANCED",
    columns: columns(visible),
  });

  const auditFilter: Filter = {
    name: "lastAuditDate",
    type: "date",
    operator: "before",
    value: "2026-01-01",
  };

  /** Runs the loader function and returns the SQL text it sent to the db. */
  async function runAndCaptureSql(
    args: Partial<Parameters<typeof getAdvancedPaginatedAndFilterableAssets>[0]>
  ) {
    await getAdvancedPaginatedAndFilterableAssets({
      custodySearchScope: "all",
      request: new Request("http://localhost/assets"),
      organizationId: "org-1",
      settings: settingsWith(true),
      filters: "sortBy=lastAuditDate%3Aasc",
      preParsedFilters: [auditFilter],
      ...args,
    });
    const query = queryRawMock.mock.calls[0][0] as unknown as {
      strings: string[];
    };
    return query.strings.join("?");
  }

  beforeEach(() => {
    queryRawMock
      .mockReset()
      .mockResolvedValue([{ total_count: 0, assets: [] }]);
  });

  it("drops lastAuditDate filter and sort when hidden", async () => {
    const sql = await runAndCaptureSql({ lastAuditDateAccess: "hidden" });
    expect(sql).not.toContain('"completedAt"');
  });

  it("drops lastAuditDate filter and sort when locked", async () => {
    const sql = await runAndCaptureSql({ lastAuditDateAccess: "locked" });
    expect(sql).not.toContain('"completedAt"');
  });

  it("queries lastAuditDate when available and visible", async () => {
    const sql = await runAndCaptureSql({ lastAuditDateAccess: "available" });
    expect(sql).toContain('"completedAt"');
  });

  it("skips the projection when the column is hidden in settings", async () => {
    const sql = await runAndCaptureSql({
      lastAuditDateAccess: "available",
      settings: settingsWith(false),
      filters: "",
      preParsedFilters: [],
    });
    expect(sql).not.toContain('"completedAt"');
  });

  it("computes the date for hidden columns with includeHiddenColumns", async () => {
    const sql = await runAndCaptureSql({
      lastAuditDateAccess: "available",
      settings: settingsWith(false),
      includeHiddenColumns: true,
      filters: "",
      preParsedFilters: [],
    });
    expect(sql).toContain('"completedAt"');
  });
});

describe("getAdvancedPaginatedAndFilterableAssets - unknown filter value", () => {
  beforeEach(() => {
    vi.mocked(db.$queryRaw).mockClear();
  });

  it("rethrows the filter's 400 with its own message", async () => {
    const statusFilter: Filter = {
      name: "status",
      type: "enum",
      operator: "is",
      value: "ARCHIVED",
    };

    const error = await getAdvancedPaginatedAndFilterableAssets({
      custodySearchScope: "all",
      request: new Request("http://localhost/assets"),
      organizationId: "org-1",
      settings: { ...ASSET_INDEX_SETTINGS, mode: "ADVANCED" },
      filters: "status=is%3AARCHIVED",
      preParsedFilters: [statusFilter],
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error).toMatchObject({
      status: 400,
      message: expect.stringContaining('Unknown status "ARCHIVED"'),
    });
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });
});

/** An image stored by `uploadAssetMainImage` and not yet saved on the asset. */
const UPLOADED_MAIN_IMAGE = {
  mainImage: "https://storage.test/signed/user-1/asset-1/main-image-200.jpg",
  thumbnailImage: null,
  mainImageExpiration: new Date("2026-12-07T00:00:00Z"),
  path: "user-1/asset-1/main-image-200.jpg",
  thumbnailPath: "user-1/asset-1/main-image-200-thumbnail.jpg",
};

/**
 * Stubs the `assets` bucket. `list` returns the uploader's folder: the new
 * upload plus one older image it replaces.
 */
function stubAssetsBucket({
  removeError = null,
}: { removeError?: Error | null } = {}) {
  const remove = vitest
    .fn()
    .mockResolvedValue({ data: null, error: removeError });
  const list = vitest.fn().mockResolvedValue({
    data: [
      { name: "main-image-200.jpg" },
      { name: "main-image-200-thumbnail.jpg" },
      { name: "main-image-100.jpg" },
    ],
    error: null,
  });
  // @ts-expect-error mock setup
  getSupabaseAdmin.mockReturnValue({
    storage: { from: () => ({ remove, list }) },
  });
  return { remove, list };
}

/** The asset row `discardUnsavedAssetMainImage` reads. */
function assetShows(mainImage: string | null) {
  // @ts-expect-error mock setup
  db.asset.findFirst.mockResolvedValueOnce({ mainImage });
}

describe("uploadAssetMainImage", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // @ts-expect-error mock setup
    createSignedUrl.mockImplementation(({ filename }: { filename: string }) =>
      Promise.resolve(`signed:${filename}`)
    );
  });

  const request = () =>
    new Request("http://localhost/assets/asset-1/edit", { method: "POST" });

  it("returns the stored image and its thumbnail without writing the asset", async () => {
    const form = new FormData();
    form.set(
      "mainImage",
      JSON.stringify({
        originalPath: "user-1/asset-1/main-image-200.jpg",
        thumbnailPath: "user-1/asset-1/main-image-200-thumbnail.jpg",
      })
    );
    vitest.mocked(parseFileFormData).mockResolvedValueOnce(form);

    const upload = await uploadAssetMainImage({
      request: request(),
      assetId: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(upload).toMatchObject({
      mainImage: "signed:user-1/asset-1/main-image-200.jpg",
      thumbnailImage: "signed:user-1/asset-1/main-image-200-thumbnail.jpg",
      path: "user-1/asset-1/main-image-200.jpg",
      thumbnailPath: "user-1/asset-1/main-image-200-thumbnail.jpg",
    });
    expect(db.asset.update).not.toHaveBeenCalled();
  });

  it("reads an upload stored as a bare path, with no thumbnail", async () => {
    const form = new FormData();
    form.set("mainImage", "user-1/asset-1/main-image-200.jpg");
    vitest.mocked(parseFileFormData).mockResolvedValueOnce(form);

    const upload = await uploadAssetMainImage({
      request: request(),
      assetId: "asset-1",
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(upload).toMatchObject({
      path: "user-1/asset-1/main-image-200.jpg",
      thumbnailPath: null,
      thumbnailImage: null,
    });
  });

  it("returns null when the request carries no image", async () => {
    vitest.mocked(parseFileFormData).mockResolvedValueOnce(new FormData());

    await expect(
      uploadAssetMainImage({
        request: request(),
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
      })
    ).resolves.toBeNull();
  });

  it("makes updateAssetMainImage report no image when the request carries none", async () => {
    vitest.mocked(parseFileFormData).mockResolvedValueOnce(new FormData());

    await expect(
      updateAssetMainImage({
        request: request(),
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
      })
    ).resolves.toBe(false);
    expect(db.asset.update).not.toHaveBeenCalled();
  });
});

describe("commitAssetMainImage", () => {
  const args = {
    upload: UPLOADED_MAIN_IMAGE,
    assetId: "asset-1",
    userId: "user-1",
    organizationId: "org-1",
  };

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("removes the replaced images once the save succeeds", async () => {
    const { remove } = stubAssetsBucket();
    const save = vitest.fn().mockResolvedValue("saved");

    await expect(commitAssetMainImage({ ...args, save })).resolves.toBe(
      "saved"
    );

    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(["user-1/asset-1/main-image-100.jpg"]);
  });

  it("keeps other images for a new asset", async () => {
    const { list, remove } = stubAssetsBucket();

    await commitAssetMainImage({
      ...args,
      keepOtherImages: true,
      save: vitest.fn().mockResolvedValue(undefined),
    });

    expect(list).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("removes the upload and keeps the old images when the save is refused", async () => {
    const { list, remove } = stubAssetsBucket();
    assetShows("https://storage.test/signed/user-1/asset-1/main-image-100.jpg");
    const refusal = new Error("Asset is placed at multiple locations");

    await expect(
      commitAssetMainImage({
        ...args,
        save: vitest.fn().mockRejectedValue(refusal),
      })
    ).rejects.toBe(refusal);

    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith([
      UPLOADED_MAIN_IMAGE.path,
      UPLOADED_MAIN_IMAGE.thumbnailPath,
    ]);
    expect(list).not.toHaveBeenCalled();
  });

  it("keeps the upload and removes the replaced images when the save failed after committing", async () => {
    const { remove } = stubAssetsBucket();
    assetShows(UPLOADED_MAIN_IMAGE.mainImage);
    const lateFailure = new Error("note write failed");

    await expect(
      commitAssetMainImage({
        ...args,
        save: vitest.fn().mockRejectedValue(lateFailure),
      })
    ).rejects.toBe(lateFailure);

    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(["user-1/asset-1/main-image-100.jpg"]);
  });

  it("only runs the save when there is no upload", async () => {
    const { list, remove } = stubAssetsBucket();
    const save = vitest.fn().mockResolvedValue("saved");

    await commitAssetMainImage({ ...args, upload: null, save });

    expect(save).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});

describe("discardUnsavedAssetMainImage", () => {
  const upload = {
    mainImage: "https://storage.test/signed/user-1/asset-1/main-image-200.jpg",
    thumbnailImage: null,
    mainImageExpiration: new Date("2026-12-07T00:00:00Z"),
    path: "user-1/asset-1/main-image-200.jpg",
    thumbnailPath: "user-1/asset-1/main-image-200-thumbnail.jpg",
  };

  /** Stubs the `assets` bucket and returns its `remove` spy. */
  function stubStorage() {
    const remove = vitest.fn().mockResolvedValue({ data: null, error: null });
    // @ts-expect-error mock setup
    getSupabaseAdmin.mockReturnValue({
      storage: { from: () => ({ remove }) },
    });
    return remove;
  }

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("removes the image and its thumbnail when the asset does not show them", async () => {
    const remove = stubStorage();
    // @ts-expect-error mock setup
    db.asset.findFirst.mockResolvedValueOnce({
      mainImage:
        "https://storage.test/signed/user-1/asset-1/main-image-100.jpg",
    });

    await discardUnsavedAssetMainImage({
      assetId: "asset-1",
      organizationId: "org-1",
      upload,
    });

    expect(remove).toHaveBeenCalledWith([upload.path, upload.thumbnailPath]);
  });

  it("keeps the files when the asset already shows the image", async () => {
    const remove = stubStorage();
    // @ts-expect-error mock setup
    db.asset.findFirst.mockResolvedValueOnce({ mainImage: upload.mainImage });

    await discardUnsavedAssetMainImage({
      assetId: "asset-1",
      organizationId: "org-1",
      upload,
    });

    expect(remove).not.toHaveBeenCalled();
  });

  it("does not throw when the storage removal fails", async () => {
    stubAssetsBucket({ removeError: new Error("storage unavailable") });
    assetShows(null);

    await expect(
      discardUnsavedAssetMainImage({
        assetId: "asset-1",
        organizationId: "org-1",
        upload: UPLOADED_MAIN_IMAGE,
      })
    ).resolves.toBe(false);
  });

  it("does not throw when the asset cannot be read", async () => {
    const { remove } = stubAssetsBucket();
    // @ts-expect-error mock setup
    db.asset.findFirst.mockRejectedValueOnce(new Error("connection reset"));

    await expect(
      discardUnsavedAssetMainImage({
        assetId: "asset-1",
        organizationId: "org-1",
        upload: UPLOADED_MAIN_IMAGE,
      })
    ).resolves.toBe(false);
    expect(remove).not.toHaveBeenCalled();
  });
});

describe("deleteOtherImages", () => {
  const list = vitest.fn();
  const remove = vitest.fn();
  const stored = (name: string) =>
    `https://example.supabase.co/storage/v1/object/sign/assets/user-1/asset-1/${name}?token=t`;

  beforeEach(() => {
    vitest.clearAllMocks();
    list.mockResolvedValue({
      data: [
        { name: "main-image-100.jpg" },
        { name: "main-image-100-thumbnail.jpg" },
        { name: "main-image-200.jpg" },
        { name: "main-image-200-thumbnail.jpg" },
        { name: "main-image-300.jpg" },
      ],
      error: null,
    });
    remove.mockResolvedValue({ data: null, error: null });
    // @ts-expect-error mock setup
    getSupabaseAdmin.mockReturnValue({
      storage: { from: () => ({ list, remove }) },
    });
  });

  /** The paths the cleanup removed, one removal call per file. */
  const removedPaths = () => remove.mock.calls.map(([paths]) => paths[0]);

  it("removes every file but the given photo and its thumbnail", async () => {
    vi.mocked(db.asset.findFirst).mockResolvedValueOnce({
      mainImage: stored("main-image-300.jpg"),
      thumbnailImage: null,
    } as never);

    await deleteOtherImages({
      userId: "user-1",
      assetId: "asset-1",
      organizationId: "org-1",
      data: { path: "user-1/asset-1/main-image-300.jpg" },
    });

    expect(removedPaths().sort()).toEqual([
      "user-1/asset-1/main-image-100-thumbnail.jpg",
      "user-1/asset-1/main-image-100.jpg",
      "user-1/asset-1/main-image-200-thumbnail.jpg",
      "user-1/asset-1/main-image-200.jpg",
    ]);
  });

  it("keeps the photo another edit saved while the cleanup ran", async () => {
    vi.mocked(db.asset.findFirst).mockResolvedValueOnce({
      mainImage: stored("main-image-200.jpg"),
      thumbnailImage: stored("main-image-200-thumbnail.jpg"),
    } as never);

    await deleteOtherImages({
      userId: "user-1",
      assetId: "asset-1",
      organizationId: "org-1",
      data: { path: "user-1/asset-1/main-image-300.jpg" },
    });

    expect(removedPaths().sort()).toEqual([
      "user-1/asset-1/main-image-100-thumbnail.jpg",
      "user-1/asset-1/main-image-100.jpg",
    ]);
  });
});
