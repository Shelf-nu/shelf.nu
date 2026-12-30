/**
 * Unit tests for the booking-model-request service.
 *
 * Shape of the mocks mirrors the existing booking/consumption-log
 * test files — inline `db` mock with `$transaction` routing the
 * callback through the same mock, plus per-method `mockResolvedValue`
 * overrides per test.
 *
 * Contract-level assertions only — no assertions on exact error
 * message strings beyond operator-clarity substrings, no
 * `toHaveBeenCalledTimes(N)` without an invariant reason.
 */
import Markdoc from "@markdoc/markdoc";
import { AssetType, BookingStatus, OrganizationRoles } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vitest } from "vitest";
import type { Mock } from "vitest";
import { URL_SHAPED_VALUE, expectValueOnlyInTag } from "@helpers/note-tags";
import { accessFor } from "@helpers/role-access";
import { db } from "~/database/db.server";
import { applyRequestGrowthRule } from "~/modules/booking/request-change.server";
import { createSystemBookingNote } from "~/modules/booking-note/service.server";
import { getUserByID } from "~/modules/user/service.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import {
  assertModelUnitsNotReservedElsewhere,
  assertOutstandingModelRequestsFit,
  claimUnstampedBookingRows,
  fulfilModelRequestsForAssets,
  findModelReservationsShortAfterArchive,
  findModelRequestShortfallsForBooking,
  getAssetModelAvailabilities,
  getAssetModelAvailability,
  getBookingModelTabData,
  measureModelPoolPeak,
  measureModelRequestsForBooking,
  lockAssetModelPoolsForShrink,
  lockAssetModelsForReservation,
  lockExistingAssetModelsForReservation,
  materializeModelRequestForAsset,
  MAX_MODELS_PER_RESERVATION_BATCH,
  removeBookingModelRequest,
  reserveModelsUpToAvailability,
  RESERVATION_BATCH_TX_TIMEOUT_MS,
  upsertBookingModelRequest,
  upsertBookingModelRequests,
} from "./service.server";
import type { ModelPoolClaim } from "./service.server";

// why: whether a grown request clears its approval is decided by the approval
// helper, which has its own suite; here only when it is asked.
vitest.mock("~/modules/booking/request-change.server", () => ({
  applyRequestGrowthRule: vitest.fn().mockResolvedValue(false),
}));

vitest.mock("~/database/db.server", () => ({
  db: {
    // why: the service calls the callback form of $transaction; route it
    // through the same mocked `db` so per-test overrides are visible
    // inside the tx callback.
    // why: the unit claim is a single conditional
    // `UPDATE ... WHERE fulfilledQuantity < quantity ... RETURNING`, so the
    // capacity check, the increment and the completion stamp are one atomic
    // statement. Tests drive it by queueing the RETURNING rows: a row means
    // "this transaction claimed a unit", an empty array means another
    // transaction took the last one.
    $queryRaw: vitest.fn(),
    $transaction: vitest
      .fn()
      .mockImplementation((callbackOrArray) =>
        typeof callbackOrArray === "function"
          ? callbackOrArray(db)
          : Promise.all(callbackOrArray)
      ),
    asset: {
      // why: the pool's unit total, one batched `groupBy` across every model a
      // call measures. Tests stage it per requested model with `stageTotal`.
      groupBy: vitest.fn().mockResolvedValue([]),
      // why: `readOwnNamedUnits` reads the units a booking already holds of a
      // model, and whether a custodian has any of them, through `asset` rather
      // than the pivot — one row per unit, custody included.
      findMany: vitest.fn().mockResolvedValue([]),
    },
    assetModel: {
      findUnique: vitest
        .fn()
        .mockResolvedValue({ id: "model-1", name: "Dell Latitude 5550" }),
      count: vitest.fn().mockResolvedValue(0),
      // why: shared by the Models tab seed list and by the reservation
      // guard's error message (which names the models that do not fit).
      findMany: vitest.fn().mockResolvedValue([]),
    },
    booking: {
      findUnique: vitest.fn().mockResolvedValue(null),
      // why: a transaction changing a booking's model reservations moves the
      // booking's version (`updatedAt`) before it takes any lock.
      updateMany: vitest.fn().mockResolvedValue({ count: 1 }),
      // why: the pool reads the OTHER bookings that touch the window, each
      // with the units it names and the reservations it is owed, so the
      // pool can be measured at the instant demand peaks.
      findMany: vitest.fn().mockResolvedValue([]),
    },
    bookingAsset: {
      // why: serves the pool's concrete-reservation rows (staged per model
      // with `stageReservedConcrete`) and the claim path's row reads. Default
      // to none.
      findMany: vitest.fn().mockResolvedValue([]),
      // why: `claimUnstampedBookingRows` writes the provenance onto rows that
      // already exist, which is the one path that stamps without inserting.
      updateMany: vitest.fn().mockResolvedValue({ count: 1 }),
    },
    bookingModelRequest: {
      // why: `fulfilModelRequestsForAssets` short-circuits on a count of the
      // booking's outstanding reservations before doing any per-asset work
      // (it avoids one round-trip per asset inside the caller's transaction).
      // Default to 1 so the existing suites exercise the loop.
      count: vitest.fn().mockResolvedValue(1),
      // why: `assertModelUnitsNotReservedElsewhere` exempts models the booking
      // reserves itself, read through this query. Default to none so the
      // guard measures every model unless a test stages an own request.
      findMany: vitest.fn().mockResolvedValue([]),
      // why: the pool's still-outstanding reservations of other bookings, one
      // batched `groupBy` across models. Staged with `stageReservedViaRequest`.
      groupBy: vitest.fn().mockResolvedValue([]),
      upsert: vitest.fn().mockResolvedValue({
        // Equal timestamps = the CREATE branch ran (Prisma stamps both
        // identically on create). Update-path tests override `updatedAt`
        // to signal the UPDATE branch (see the service's `wasCreated`).
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
        id: "req-1",
        bookingId: "booking-1",
        assetModelId: "model-1",
        quantity: 3,
      }),
      findUnique: vitest.fn().mockResolvedValue(null),
      delete: vitest.fn().mockResolvedValue({}),
      // why: cancellation deletes through `deleteMany` so the
      // "nothing assigned" guard rides in the statement's own WHERE clause.
      deleteMany: vitest.fn().mockResolvedValue({ count: 1 }),
      update: vitest.fn().mockResolvedValue({}),
    },
    bookingNote: {
      create: vitest.fn().mockResolvedValue({}),
      // why: `fulfilModelRequestsForAssets` writes the notes for every unit it
      // assigns in one statement at the end of its loop.
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
    },
    custody: {
      // why: the pool's custody rows, read across models in one statement.
      // Staged per model with `stageInCustody`.
      findMany: vitest.fn().mockResolvedValue([]),
    },
    // why: `recordEvent` writes through the same client it is handed, so the
    // in-tx event writes land here (the `$transaction` mock routes `tx` back
    // to this object).
    activityEvent: {
      create: vitest.fn().mockResolvedValue({}),
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
    },
    // why: `recordEvent` falls back to its own actor lookup when the caller
    // does not supply `actorSnapshot`. The service always supplies one, so
    // this mock exists to make that invariant assertable — a call here means
    // a redundant user read crept back into a transaction.
    user: {
      findUnique: vitest.fn().mockResolvedValue({
        firstName: "Test",
        lastName: "User",
        displayName: null,
      }),
      // why: a pool refusal reads the acting user's date preferences through
      // `resolveUserFormatPrefsById` to print the peak day. Default to no row
      // (preferences then fall back to the request hints); tests that pin a
      // preference stage it.
      findFirst: vitest.fn().mockResolvedValue(null),
    },
  },
}));

// why: activity-note actor load pulls user metadata; stub to return the
// minimal fields the markdoc wrapper expects.
vitest.mock("~/modules/user/service.server", () => ({
  getUserByID: vitest.fn().mockResolvedValue({
    id: "user-1",
    firstName: "Test",
    lastName: "User",
  }),
}));

// why: system-booking-note write isn't the focus of these tests — stub
// so tests don't care whether it succeeds. The in-tx write inside
// `materializeModelRequestForAsset` goes through the mocked
// `tx.bookingNote.create` above.
vitest.mock("~/modules/booking-note/service.server", () => ({
  createSystemBookingNote: vitest.fn().mockResolvedValue({}),
}));

/**
 * Answers the booking's draft re-check (the raw read naming `"creatorId"`)
 * with a draft another member created, and every other raw statement as the
 * test already staged it.
 *
 * why: the draft rule runs for real here; only its row read is staged, on the
 * same raw-query stub the suite routes by statement.
 */
function answerBookingAsOthersDraft() {
  answerBookingWriteLockWith({ status: "DRAFT", creatorId: "someone-else" });
}

/**
 * Answers the write-rule re-check with a reservation another member created
 * and holds: a restricted member who passed the route's ownership check on an
 * earlier read no longer owns it.
 *
 * why: as {@link answerBookingAsOthersDraft}, only the locked row is staged.
 */
function answerBookingAsHeldBySomeoneElse() {
  answerBookingWriteLockWith({
    status: "RESERVED",
    creatorId: "someone-else",
    custodianUserId: "someone-else",
  });
}

/**
 * Routes the raw read naming `"creatorId"` (the write-rule lock) to `row`,
 * and every other raw statement to what the test already staged.
 */
function answerBookingWriteLockWith(row: Record<string, unknown>) {
  const staged = vitest.mocked(db.$queryRaw).getMockImplementation();
  vitest
    .mocked(db.$queryRaw)
    .mockImplementation(((
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) =>
      Array.isArray(strings) && strings.join("").includes('"creatorId"')
        ? Promise.resolve([row])
        : staged
        ? (staged as (...args: unknown[]) => unknown)(strings, ...values)
        : Promise.resolve([])) as never);
}

/**
 * Simulates the conditional claim statement:
 *
 *   UPDATE ... SET fulfilledQuantity = fulfilledQuantity + 1,
 *                  fulfilledAt = CASE WHEN +1 >= quantity THEN NOW() ...
 *   WHERE id = $1 AND fulfilledQuantity < quantity
 *   RETURNING fulfilledQuantity, quantity
 *
 * why: the claim is raw SQL, so a plain `mockResolvedValue` would let a test
 * pass while the statement's actual capacity semantics regressed. Reading the
 * row the test already staged on `findUnique` keeps the mock honest: it
 * refuses when full, returns the POST-write count when it claims, and mutates
 * the staged row so a loop's next read sees the committed value.
 */
function installClaimSimulator() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (db.$queryRaw as any).mockImplementation(
    async (strings: TemplateStringsArray) => {
      // why: two different raw statements reach this one stub — the pool lock
      // and the unit claim. Answering both from a single queue lets the lock
      // consume a row meant for the claim, so the stub routes on the statement
      // it was handed: the lock is the one naming "AssetModel", and it expects
      // a row back (an empty result means "not in this workspace").
      const sql = Array.isArray(strings) ? strings.join("") : "";
      if (sql.includes('"AssetModel"')) {
        return [{ id: MODEL_ID }];
      }
      // why: the draft re-check under the booking lock reads the booking's
      // status and creator. No row passes it; falling through would claim a
      // unit for a statement that only reads.
      if (sql.includes('"creatorId"')) {
        return [];
      }
      // why: the reservation-row lock is a third raw statement reaching this
      // stub. It must report whether the row exists and change nothing —
      // falling through to the claim branch below would silently increment
      // `fulfilledQuantity` on every upsert the suite runs.
      // why: the claim's eligible-row lock is a fourth raw statement reaching
      // this stub. It answers from the same staged rows as the typed read that
      // follows it, so one `stageRows` call still describes the whole fixture.
      // Falling through would increment `fulfilledQuantity` for a statement
      // that discharges nothing.
      if (sql.includes("FOR UPDATE") && sql.includes('"BookingAsset"')) {
        const eligible = (await (
          db.bookingAsset.findMany as unknown as (args: {
            where: { bookingModelRequestId: null };
          }) => Promise<Array<{ asset: { id: string } }>>
        )({ where: { bookingModelRequestId: null } })) as Array<{
          asset: { id: string };
        }>;
        return (eligible ?? []).map((eligibleRow) => ({
          assetId: eligibleRow.asset.id,
        }));
      }
      if (sql.includes("FOR UPDATE") && sql.includes('"BookingModelRequest"')) {
        const locked = await (
          db.bookingModelRequest.findUnique as unknown as FindUniqueRequestMock
        )();
        return locked ? [{ id: locked.id ?? "req-1" }] : [];
      }
      const row = await (
        db.bookingModelRequest.findUnique as unknown as FindUniqueRequestMock
      )();
      if (!row) return [];
      if (row.fulfilledQuantity >= row.quantity) return [];
      row.fulfilledQuantity += 1;
      if (row.fulfilledQuantity >= row.quantity) row.fulfilledAt = new Date();
      return [
        {
          fulfilledQuantity: row.fulfilledQuantity,
          quantity: row.quantity,
          // Mirrors the statement's RETURNING: the completion stamp is
          // computed by the database, and the event reports that value rather
          // than a second one minted in JS.
          fulfilledAt: row.fulfilledAt ?? null,
        },
      ];
    }
  );
}

/**
 * Raw statements issued this test, in call order, with the SQL flattened so a
 * test can name the table it is asserting about rather than an index. Several
 * raw statements reach the same mock, and indexing into `calls` couples every
 * assertion to how many locks the code happens to take.
 */
function rawStatements() {
  const mock = (db.$queryRaw as ReturnType<typeof vitest.fn>).mock;
  return mock.calls.map((call, index) => ({
    sql: (call[0] as TemplateStringsArray).join("?"),
    values: call.slice(1),
    order: mock.invocationCallOrder[index],
  }));
}

/** The single statement locking `table`, or undefined when none was issued. */
function lockOn(table: string) {
  return rawStatements().find(
    (statement) =>
      statement.sql.includes(`"${table}"`) &&
      statement.sql.includes("FOR UPDATE")
  );
}

/**
 * The `AssetModel` ids locked this test, in lock order. A batched lock passes
 * its ids as one `Prisma.join` fragment, so that fragment is expanded; a
 * single-model lock passes the id as its first value.
 */
function lockedAssetModelIds(): unknown[] {
  return rawStatements()
    .filter(
      (statement) =>
        statement.sql.includes('"AssetModel"') &&
        statement.sql.includes("FOR UPDATE")
    )
    .flatMap((statement) => joinedValues(statement.values[0]));
}

/** The values of a `Prisma.join` fragment, or the value itself. */
function joinedValues(value: unknown): unknown[] {
  return value !== null &&
    typeof value === "object" &&
    Array.isArray((value as { values?: unknown }).values)
    ? (value as { values: unknown[] }).values
    : [value];
}

/**
 * Answers an `AssetModel` lock with one row per id it asks for, so the
 * org-scoped lock finds every model it is asked for, batched or single.
 *
 * why: the lock is raw SQL; answering with the ids it was handed keeps a
 * multi-model lock from reading as "a model is missing" (404).
 */
function stageEveryModelLockable() {
  (db.$queryRaw as unknown as Mock).mockImplementation(
    (_strings: TemplateStringsArray, ...values: unknown[]) =>
      Promise.resolve(joinedValues(values[0]).map((id) => ({ id })))
  );
}

/** The model ids a batched pool read asks about, read off its `where`. */
function modelIdsAskedFor(args: unknown): string[] {
  const { where, select } =
    (args as
      | {
          where?: {
            assetModelId?: unknown;
            asset?: { assetModelId?: unknown };
          };
          select?: { modelRequests?: { where?: { assetModelId?: unknown } } };
        }
      | undefined) ?? {};
  const filter =
    where?.assetModelId ??
    where?.asset?.assetModelId ??
    select?.modelRequests?.where?.assetModelId;
  if (typeof filter === "string") return [filter];
  return (filter as { in?: string[] } | undefined)?.in ?? [];
}

/**
 * `units` one-unit custody rows on every model the read asks about, each on
 * its own unit (`<model>-custody-<n>`), distinct from the units other bookings
 * hold by name unless a test names one of these ids itself.
 */
function unitRowsPerModel(args: unknown, units: number) {
  return modelIdsAskedFor(args).flatMap((assetModelId) =>
    Array.from({ length: units }, (_, i) => ({
      assetId: `${assetModelId}-custody-${i + 1}`,
      quantity: 1,
      asset: { assetModelId },
    }))
  );
}

/**
 * Stages `total` active units of EVERY model a pool read asks about.
 *
 * why: the pool is read in one batched `groupBy` across models, so the stub
 * answers per requested model. Every model gets the same pool, which is what
 * the scenarios in this file describe.
 */
function stageTotal(total: number) {
  (db.asset.groupBy as unknown as Mock).mockImplementation((args: unknown) =>
    Promise.resolve(
      total === 0
        ? []
        : modelIdsAskedFor(args).map((assetModelId) => ({
            assetModelId,
            _count: { _all: total },
          }))
    )
  );
}

/**
 * Stages `units` in custody on every model a pool read asks about.
 *
 * why: custody is read as rows across models and summed per model in code.
 */
function stageInCustody(units: number) {
  (db.custody.findMany as unknown as Mock).mockImplementation((args: unknown) =>
    Promise.resolve(unitRowsPerModel(args, units))
  );
}

/**
 * What the one other booking in these scenarios holds of every model a pool
 * read asks about: units by name, and a reservation still owed.
 *
 * why: the pool reads the OTHER bookings that touch the window in one
 * `booking.findMany`, each with its named units and its reservations, so both
 * stagings feed that single read. Every model gets the same claim, spanning
 * the whole window, which is what the scenarios in this file describe.
 */
let pooledNamedUnits = 0;
let pooledRequest = { quantity: 0, fulfilledQuantity: 0 };
function installPoolBookings() {
  (db.booking.findMany as unknown as Mock).mockImplementation(
    (args: unknown) => {
      const ids = modelIdsAskedFor(args);
      if (ids.length === 0) return Promise.resolve([]);
      const bookingAssets = ids.flatMap((assetModelId) =>
        Array.from({ length: pooledNamedUnits }, (_, i) => ({
          assetId: `${assetModelId}-elsewhere-${i + 1}`,
          asset: { assetModelId },
        }))
      );
      const modelRequests =
        pooledRequest.quantity > 0
          ? ids.map((assetModelId) => ({ assetModelId, ...pooledRequest }))
          : [];
      if (bookingAssets.length === 0 && modelRequests.length === 0) {
        return Promise.resolve([]);
      }
      return Promise.resolve([
        { ...OTHER_BOOKING, bookingAssets, modelRequests },
      ]);
    }
  );
}

/** Stages `units` booked by name on the other booking, for every model. */
function stageReservedConcrete(units: number) {
  pooledNamedUnits = units;
  installPoolBookings();
}

/**
 * Stages the other booking's model reservation, for every model: `quantity`
 * promised, `fulfilledQuantity` of it already delivered.
 */
function stageReservedViaRequest(quantity: number, fulfilledQuantity = 0) {
  pooledRequest = { quantity, fulfilledQuantity };
  installPoolBookings();
}

/** Stages exactly these other bookings for the pool read, dates and all. */
function stageOtherBookings(
  bookings: Array<{
    id: string;
    name: string;
    from: Date;
    to: Date;
    bookingAssets?: Array<{
      assetId: string;
      checkedOutAt?: Date | null;
      checkedInAt?: Date | null;
      asset: { assetModelId: string };
    }>;
    modelRequests?: Array<{
      assetModelId: string;
      quantity: number;
      fulfilledQuantity: number;
    }>;
  }>
) {
  (db.booking.findMany as unknown as Mock).mockResolvedValue(
    bookings.map((booking) => ({
      bookingAssets: [],
      modelRequests: [],
      ...booking,
    }))
  );
}

const BOOKING_ID = "booking-1";
const ORG_ID = "org-1";
const USER_ID = "user-1";
/**
 * An acting member who may write every booking, so the write rule asked under
 * the booking lock comes down to the draft rule alone.
 */
const ADMIN_ACCESS = accessFor([OrganizationRoles.ADMIN]);
const MODEL_ID = "model-1";

/** Shape of an `ActivityEvent` row as `recordEvent` writes it. */
type RecordedEvent = {
  action: string;
  entityType: string;
  entityId: string;
  bookingId: string | null;
  assetId: string | null;
  actorUserId: string | null;
  field: string | null;
  fromValue?: unknown;
  toValue?: unknown;
  meta?: Record<string, unknown>;
};

/** Every activity event written during the current test, in write order. */
function recordedEvents(): RecordedEvent[] {
  return (
    db.activityEvent.create as unknown as {
      mock: { calls: Array<[{ data: RecordedEvent }]> };
    }
  ).mock.calls.map((call) => call[0].data);
}

/** The activity events written for one action, in write order. */
function eventsOfAction(action: string): RecordedEvent[] {
  return recordedEvents().filter((event) => event.action === action);
}

/**
 * Markdoc tag nodes in a note, parsed exactly as the note feed parses it.
 *
 * Note content legitimately contains `{% link %}` tags we emit ourselves, so
 * the stored-XSS assertion is not "no tags" — it is "no tag the caller chose".
 * See `.claude/rules/sanitize-note-content-markdoc.md`.
 */
function markdocTagsIn(content: string) {
  return [...Markdoc.parse(content).walk()].filter(
    (node) => node.type === "tag"
  );
}

const from = new Date("2026-05-01T09:00:00Z");
const to = new Date("2026-05-05T18:00:00Z");

/** The one other booking every staged pool claim belongs to. */
const OTHER_BOOKING = { id: "booking-other", name: "Other booking", from, to };

/**
 * The `findUnique` mock as this suite drives it: the `$queryRaw` stub calls it
 * with no arguments and mutates the reservation row it resolves to. Cast via
 * `unknown`: Prisma's generic signature does not overlap this zero-arg shape.
 */
type FindUniqueRequestMock = Mock<
  () => Promise<{
    id?: string;
    fulfilledQuantity: number;
    quantity: number;
    fulfilledAt?: Date | null;
  } | null>
>;

describe("getAssetModelAvailability", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    installClaimSimulator();
    // why: clearAllMocks only resets call history — `mockResolvedValue`
    // implementations from earlier describe blocks leak into later ones.
    // Re-default the pool reads so each test starts from a clean pool.
    stageTotal(0);
    stageInCustody(0);
    stageReservedConcrete(0);
    stageReservedViaRequest(0);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue(null);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue(null);
  });

  it("returns total − inCustody − reserved for a clean window", async () => {
    expect.assertions(1);
    stageTotal(10);
    stageInCustody(1);
    stageReservedConcrete(2);
    stageReservedViaRequest(3);

    const result = await getAssetModelAvailability({
      assetModelId: MODEL_ID,
      organizationId: ORG_ID,
      bookingId: BOOKING_ID,
      from,
      to,
    });

    // 10 total − 1 custody − 2 concrete booking − 3 model-level requests = 4
    expect(result).toEqual({
      total: 10,
      inCustody: 1,
      reservedConcrete: 2,
      reservedViaRequest: 3,
      reserved: 5,
      available: 4,
      peak: {
        at: from,
        requestedBy: [
          { id: OTHER_BOOKING.id, name: OTHER_BOOKING.name, outstanding: 3 },
        ],
      },
      notReturned: { count: 0, bookings: [] },
    });
  });

  /** Another booking, as the pool read returns it. */
  const otherBooking = (
    id: string,
    bookingFrom: Date,
    bookingTo: Date,
    name = id
  ) => ({ id, name, from: bookingFrom, to: bookingTo });
  const unit = (assetId: string) => ({
    assetId,
    asset: { assetModelId: MODEL_ID },
  });
  const request = (quantity: number, fulfilledQuantity = 0) => ({
    assetModelId: MODEL_ID,
    quantity,
    fulfilledQuantity,
  });
  const day = (d: number, hour = 9) =>
    new Date(`2026-05-0${d}T${String(hour).padStart(2, "0")}:00:00Z`);
  const measure = (
    window: { from: Date | null; to: Date | null } = { from, to }
  ) =>
    getAssetModelAvailability({
      assetModelId: MODEL_ID,
      organizationId: ORG_ID,
      bookingId: BOOKING_ID,
      from: window.from,
      to: window.to,
    });

  it("measures the pool at its busiest instant, not the sum of every booking touching the window", async () => {
    expect.assertions(3);
    // Three bookings run one after the other inside the window, each with
    // one unit. Added up they look like three units, the whole pool; at no
    // instant is more than one out. Long bookings that hand units from one
    // job to the next look exactly like this, and they have to fit.
    stageTotal(3);
    stageOtherBookings([
      { ...otherBooking("a", day(1), day(2)), bookingAssets: [unit("unit-1")] },
      {
        ...otherBooking("b", day(2, 12), day(3)),
        bookingAssets: [unit("unit-2")],
      },
      { ...otherBooking("c", day(4), day(5)), bookingAssets: [unit("unit-3")] },
    ]);

    const result = await measure();

    expect(result.reservedConcrete).toBe(1);
    expect(result.available).toBe(2);
    expect(result.peak.at).toEqual(from);
  });

  describe("a booking whose units left ahead of its planned start", () => {
    /** A unit that left at `leftAt`, and came back at `backAt` if given. */
    const unitOut = (assetId: string, leftAt: Date, backAt?: Date) => ({
      ...unit(assetId),
      checkedOutAt: leftAt,
      checkedInAt: backAt ?? null,
    });

    it("counts the unit from when it left, on a booking that starts after the window", async () => {
      expect.assertions(3);
      stageTotal(2);
      // The booking runs days 6 to 7, after the window (days 1 to 5), but
      // its unit went out on day 2: it is off the shelf from then on.
      stageOtherBookings([
        {
          ...otherBooking("early", day(6), day(7)),
          bookingAssets: [unitOut("unit-1", day(2))],
        },
      ]);

      const result = await measure({ from: day(1), to: day(5) });

      expect(result.reservedConcrete).toBe(1);
      expect(result.available).toBe(1);
      expect(result.peak.at).toEqual(day(2));
    });

    it("leaves the pool whole before the unit left", async () => {
      expect.assertions(1);
      stageTotal(2);
      stageOtherBookings([
        {
          ...otherBooking("early", day(6), day(7)),
          bookingAssets: [unitOut("unit-1", day(4))],
        },
      ]);

      // The window ends before the departure.
      const result = await measure({ from: day(1), to: day(3) });

      expect(result.available).toBe(2);
    });

    it("does not count a unit that left early and is back", async () => {
      expect.assertions(1);
      stageTotal(2);
      stageOtherBookings([
        {
          ...otherBooking("early", day(6), day(7)),
          bookingAssets: [unitOut("unit-1", day(2), day(3))],
        },
      ]);

      const result = await measure({ from: day(1), to: day(5) });

      expect(result.available).toBe(2);
    });

    it("does not count a unit that has not left before the booking's start", async () => {
      expect.assertions(1);
      stageTotal(2);
      stageOtherBookings([
        {
          ...otherBooking("planned", day(4), day(5)),
          bookingAssets: [unit("unit-1")],
        },
      ]);

      // Days 1 to 3: the booking starts on day 4 and nothing has left.
      const result = await measure({ from: day(1), to: day(3) });

      expect(result.available).toBe(2);
    });

    it("counts the unit before the start of a booking the window overlaps", async () => {
      expect.assertions(2);
      stageTotal(1);
      // The booking starts on day 4, inside the window; its unit left on
      // day 1, so the pool is empty from the window's first instant.
      stageOtherBookings([
        {
          ...otherBooking("early", day(4), day(5)),
          bookingAssets: [unitOut("unit-1", day(1, 8))],
        },
      ]);

      const result = await measure({ from: day(1), to: day(5) });

      expect(result.available).toBe(0);
      expect(result.peak.at).toEqual(day(1));
    });

    it("counts one unit once across its early stretch and the booking's own dates", async () => {
      expect.assertions(2);
      stageTotal(2);
      stageOtherBookings([
        {
          ...otherBooking("early", day(3), day(5)),
          bookingAssets: [unitOut("unit-1", day(2))],
        },
      ]);

      const result = await measure({ from: day(1), to: day(5) });

      // One unit at every instant, and held from the departure on day 2: the
      // booking's own dates alone would put the first claim on day 3.
      expect(result.reservedConcrete).toBe(1);
      expect(result.peak.at).toEqual(day(2));
    });

    it("treats a unit that left exactly at the booking's start as an ordinary booked unit", async () => {
      expect.assertions(2);
      stageTotal(2);
      stageOtherBookings([
        {
          ...otherBooking("on-time", day(4), day(5)),
          bookingAssets: [unitOut("unit-1", day(4))],
        },
      ]);

      // Days 1 to 3 end before the start: nothing is out yet.
      expect((await measure({ from: day(1), to: day(3) })).available).toBe(2);
      // Over the booking's own dates the unit counts once.
      expect((await measure({ from: day(1), to: day(5) })).available).toBe(1);
    });

    it("counts a unit sent out again after a return from its latest departure", async () => {
      expect.assertions(2);
      stageTotal(2);
      // Out on day 1, back on day 2, out again on day 3: the return marker
      // is older than the departure, so the unit is out.
      stageOtherBookings([
        {
          ...otherBooking("early", day(6), day(7)),
          bookingAssets: [
            { ...unit("unit-1"), checkedOutAt: day(3), checkedInAt: day(2) },
          ],
        },
      ]);

      const result = await measure({ from: day(1), to: day(5) });

      expect(result.available).toBe(1);
      expect(result.peak.at).toEqual(day(3));
    });

    it("counts the unit once on a read without dates", async () => {
      expect.assertions(1);
      stageTotal(2);
      stageOtherBookings([
        {
          ...otherBooking("early", day(6), day(7)),
          bookingAssets: [unitOut("unit-1", day(2))],
        },
      ]);

      // Without a window every claim is concurrent: the early stretch and the
      // booking's own dates name the same unit, which is one unit.
      const result = await measure({ from: null, to: null });

      expect(result.reservedConcrete).toBe(1);
    });

    it("does not charge a unit in custody a second time for leaving early", async () => {
      expect.assertions(2);
      stageTotal(2);
      // why: custody is deducted in full, so the same unit named on a booking
      // must not be deducted again, whichever stretch names it.
      (db.custody.findMany as unknown as Mock).mockResolvedValue([
        {
          assetId: "unit-1",
          quantity: 1,
          asset: { assetModelId: MODEL_ID },
        },
      ]);
      stageOtherBookings([
        {
          ...otherBooking("early", day(6), day(7)),
          bookingAssets: [unitOut("unit-1", day(2))],
        },
      ]);

      const result = await measure({ from: day(1), to: day(5) });

      expect(result.inCustody).toBe(1);
      expect(result.reservedConcrete).toBe(0);
    });

    it("measures a single instant by the units out at it, not a later booking's whole claim", async () => {
      expect.assertions(2);
      stageTotal(3);
      // The booking runs days 6 to 7, names two units and is owed one more.
      // One unit left on day 2. At the instant of day 3 only that unit is
      // off the shelf.
      stageOtherBookings([
        {
          ...otherBooking("early", day(6), day(7)),
          bookingAssets: [unitOut("unit-1", day(2)), unit("unit-2")],
          modelRequests: [request(1)],
        },
      ]);

      const result = await measure({ from: day(3), to: day(3) });

      expect(result.reservedConcrete).toBe(1);
      expect(result.available).toBe(2);
    });

    it("asks for bookings that start after the window with a unit already out", async () => {
      expect.assertions(1);
      stageTotal(1);

      await measure({ from: day(1), to: day(5) });

      expect(db.booking.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([
              // The bookings whose own dates overlap the window, as before.
              { from: { lte: day(5) }, to: { gte: day(1) } },
              { from: { gte: day(1) }, to: { lte: day(5) } },
              {
                from: { gt: day(5) },
                bookingAssets: {
                  some: {
                    asset: expect.objectContaining({
                      assetModelId: { in: [MODEL_ID] },
                    }),
                    checkedOutAt: { lte: day(5) },
                  },
                },
              },
            ]),
          }),
        })
      );
    });
  });

  describe("a unit still out on a booking whose end has passed", () => {
    /** A unit that left at `leftAt`, and came back at `backAt` if given. */
    const unitOut = (assetId: string, leftAt: Date, backAt?: Date) => ({
      ...unit(assetId),
      checkedOutAt: leftAt,
      checkedInAt: backAt ?? null,
    });

    // The fixtures sit in May 2026 and the clock is real, so a booking that
    // ended in May has an end that has passed.

    it("keeps the unit in the free count and reports it as not returned, with the booking holding it", async () => {
      expect.assertions(2);
      stageTotal(3);
      // The booking ran days 1 to 2 and its unit never came back. The window
      // is days 4 to 5: by its dates the booking is over, so the unit counts
      // as free there, and the read says it is not on the shelf yet.
      stageOtherBookings([
        {
          ...otherBooking("late", day(1), day(2), "Late shoot"),
          bookingAssets: [unitOut("unit-1", day(1))],
        },
      ]);

      const result = await measure({ from: day(4), to: day(5) });

      expect(result.available).toBe(3);
      expect(result.notReturned).toEqual({
        count: 1,
        bookings: [{ id: "late", name: "Late shoot", units: 1 }],
      });
    });

    it("reports nothing when the booking's unit is back", async () => {
      expect.assertions(1);
      stageTotal(3);
      stageOtherBookings([
        {
          ...otherBooking("done", day(1), day(2)),
          bookingAssets: [unitOut("unit-1", day(1), day(2))],
        },
      ]);

      const result = await measure({ from: day(4), to: day(5) });

      expect(result.notReturned).toEqual({ count: 0, bookings: [] });
    });

    it("reports nothing for a unit that never left", async () => {
      expect.assertions(1);
      stageTotal(3);
      stageOtherBookings([
        {
          ...otherBooking("unused", day(1), day(2)),
          bookingAssets: [unit("unit-1")],
        },
      ]);

      const result = await measure({ from: day(4), to: day(5) });

      expect(result.notReturned).toEqual({ count: 0, bookings: [] });
    });

    it("takes no unit from the pool for a booking that ended before the window", async () => {
      expect.assertions(2);
      stageTotal(1);
      // The late booking also still owes itself a unit by model. Neither its
      // named unit nor that request reaches the window.
      stageOtherBookings([
        {
          ...otherBooking("late", day(1), day(2)),
          bookingAssets: [unitOut("unit-1", day(1))],
          modelRequests: [request(1)],
        },
      ]);

      const result = await measure({ from: day(4), to: day(5) });

      expect(result.reserved).toBe(0);
      expect(result.available).toBe(1);
    });

    it("does not report a unit a custodian holds, which the pool already deducts", async () => {
      expect.assertions(2);
      stageTotal(2);
      // why: the late unit is the one a custodian holds, so the custody read
      // has to name it, not only count it.
      (db.custody.findMany as unknown as Mock).mockResolvedValue([
        { assetId: "unit-1", quantity: 1, asset: { assetModelId: MODEL_ID } },
      ]);
      stageOtherBookings([
        {
          ...otherBooking("late", day(1), day(2)),
          bookingAssets: [unitOut("unit-1", day(1))],
        },
      ]);

      const result = await measure({ from: day(4), to: day(5) });

      expect(result.available).toBe(1);
      expect(result.notReturned).toEqual({ count: 0, bookings: [] });
    });

    it("does not report a unit another booking names inside the window, which the pool already deducts", async () => {
      expect.assertions(2);
      stageTotal(2);
      // The late unit is also named on a booking inside the window, so it is
      // already counted as reserved there, not as free.
      stageOtherBookings([
        {
          ...otherBooking("late", day(1), day(2)),
          bookingAssets: [unitOut("unit-1", day(1))],
        },
        {
          ...otherBooking("next", day(4), day(5)),
          bookingAssets: [unit("unit-1")],
        },
      ]);

      const result = await measure({ from: day(4), to: day(5) });

      expect(result.available).toBe(1);
      expect(result.notReturned).toEqual({ count: 0, bookings: [] });
    });

    it("never reports more units than the pool counts as free", async () => {
      expect.assertions(2);
      stageTotal(2);
      // Both units are late, and a booking inside the window is owed one by
      // model: one unit is free, so at most one of the free units is late.
      stageOtherBookings([
        {
          ...otherBooking("late", day(1), day(2)),
          bookingAssets: [unitOut("unit-1", day(1)), unitOut("unit-2", day(1))],
        },
        {
          ...otherBooking("next", day(4), day(5)),
          modelRequests: [request(1)],
        },
      ]);

      const result = await measure({ from: day(4), to: day(5) });

      expect(result.available).toBe(1);
      expect(result.notReturned).toEqual({
        count: 1,
        bookings: [{ id: "late", name: "late", units: 2 }],
      });
    });

    it("reports nothing without a window, where every booking already competes", async () => {
      expect.assertions(2);
      stageTotal(2);
      stageOtherBookings([
        {
          ...otherBooking("late", day(1), day(2)),
          bookingAssets: [unitOut("unit-1", day(1))],
        },
      ]);

      const result = await measure({ from: null, to: null });

      expect(result.reservedConcrete).toBe(1);
      expect(result.notReturned).toEqual({ count: 0, bookings: [] });
    });

    describe("with the clock inside the other booking", () => {
      beforeEach(() => {
        // why: "late" depends on the current instant; the clock is pinned to
        // the middle of a booking that runs days 1 to 2.
        vitest.useFakeTimers({ toFake: ["Date"] });
        vitest.setSystemTime(new Date(day(1).getTime() + 60 * 60 * 1000));
      });
      afterEach(() => {
        vitest.useRealTimers();
      });

      it("reports nothing, and claims nothing, for a booking that is still running", async () => {
        expect.assertions(3);
        stageTotal(3);
        // Out as planned and due back on day 2, before the window opens.
        stageOtherBookings([
          {
            ...otherBooking("running", day(1), day(2)),
            bookingAssets: [unitOut("unit-1", day(1))],
          },
        ]);

        const result = await measure({ from: day(4), to: day(5) });

        expect(result.available).toBe(3);
        expect(result.reservedConcrete).toBe(0);
        expect(result.notReturned).toEqual({ count: 0, bookings: [] });
      });

      it("asks only for bookings whose end has passed", async () => {
        expect.assertions(1);
        stageTotal(1);

        await measure({ from: day(4), to: day(5) });

        expect(db.booking.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              OR: expect.arrayContaining([
                expect.objectContaining({
                  to: { lt: new Date(day(1).getTime() + 60 * 60 * 1000) },
                }),
              ]),
            }),
          })
        );
      });
    });

    it("still reports a late unit that a booking starting after the window also names", async () => {
      expect.assertions(2);
      stageTotal(3);
      // The later booking (days 8 to 9) names the late unit and one more, and
      // sent only the other one out early, on day 4. That early unit is what
      // brings the booking into this read; its planned claim, the one naming
      // the late unit, is not active in the window and hides nothing.
      stageOtherBookings([
        {
          ...otherBooking("late", day(1), day(2), "Late shoot"),
          bookingAssets: [unitOut("unit-1", day(1))],
        },
        {
          ...otherBooking("later", day(8), day(9)),
          bookingAssets: [unit("unit-1"), unitOut("unit-2", day(4))],
        },
      ]);

      const result = await measure({ from: day(4), to: day(5) });

      expect(result.available).toBe(2);
      expect(result.notReturned.count).toBe(1);
    });

    it("counts an ended booking in full when the window has no end", async () => {
      expect.assertions(2);
      stageTotal(3);
      // With one end of the window missing every booking competes, so the
      // unit is deducted, and nothing is reported as late.
      stageOtherBookings([
        {
          ...otherBooking("late", day(1), day(2), "Late shoot"),
          bookingAssets: [unitOut("unit-1", day(1))],
        },
      ]);

      const result = await measure({ from: day(4), to: null });

      expect(result.available).toBe(2);
      expect(result.notReturned).toEqual({ count: 0, bookings: [] });
    });

    it("asks for bookings that ended before the window with a unit still out", async () => {
      expect.assertions(1);
      stageTotal(1);

      await measure({ from: day(4), to: day(5) });

      expect(db.booking.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([
              {
                to: { lt: day(4) },
                bookingAssets: {
                  some: {
                    asset: expect.objectContaining({
                      assetModelId: { in: [MODEL_ID] },
                    }),
                    checkedOutAt: { not: null },
                  },
                },
              },
            ]),
          }),
        })
      );
    });
  });

  it("counts a unit that moves from one booking to the next once", async () => {
    expect.assertions(2);
    stageTotal(2);
    // The same unit, booked on two consecutive jobs: one physical unit.
    stageOtherBookings([
      { ...otherBooking("a", day(1), day(2)), bookingAssets: [unit("unit-1")] },
      { ...otherBooking("b", day(3), day(4)), bookingAssets: [unit("unit-1")] },
    ]);

    const result = await measure();

    expect(result.reservedConcrete).toBe(1);
    expect(result.available).toBe(1);
  });

  it("treats a booking that ends exactly when another starts as not overlapping", async () => {
    expect.assertions(1);
    stageTotal(2);
    // Same tie-break as the quantity-tracked sweep: the hand-over instant
    // belongs to the booking that starts, not the one that ends.
    stageOtherBookings([
      { ...otherBooking("a", day(1), day(3)), bookingAssets: [unit("unit-1")] },
      { ...otherBooking("b", day(3), day(5)), bookingAssets: [unit("unit-2")] },
    ]);

    const result = await measure();

    expect(result.reservedConcrete).toBe(1);
  });

  it("charges a model reservation only while its booking runs, and names it", async () => {
    expect.assertions(1);
    stageTotal(3);
    stageOtherBookings([
      { ...otherBooking("a", day(1), day(2)), bookingAssets: [unit("unit-1")] },
      {
        ...otherBooking("req", day(4), day(5), "Trial"),
        modelRequests: [request(2)],
      },
    ]);

    const result = await measure();

    // One unit out on day 1, two promised on day 4: the pool is tightest on
    // day 4, and that is where the numbers and the date come from.
    expect(result).toMatchObject({
      reservedConcrete: 0,
      reservedViaRequest: 2,
      available: 1,
      peak: {
        at: day(4),
        requestedBy: [{ id: "req", name: "Trial", outstanding: 2 }],
      },
    });
  });

  it("points at the earliest instant when two instants tie", async () => {
    expect.assertions(1);
    stageTotal(3);
    stageOtherBookings([
      { ...otherBooking("a", day(1), day(2)), bookingAssets: [unit("unit-1")] },
      {
        ...otherBooking("req", day(4), day(5), "Trial"),
        modelRequests: [request(1)],
      },
    ]);

    const result = await measure();

    // The first day the operator would have to free is the useful one.
    expect(result.peak).toEqual({ at: from, requestedBy: [] });
  });

  it("ignores the units of a reservation that are already fulfilled", async () => {
    expect.assertions(1);
    stageTotal(5);
    stageOtherBookings([{ ...OTHER_BOOKING, modelRequests: [request(3, 2)] }]);

    const result = await measure();

    // Fulfilled units arrive as named rows; only the outstanding one is owed.
    expect(result.reservedViaRequest).toBe(1);
  });

  it("counts every claim as concurrent when from/to are missing", async () => {
    expect.assertions(1);
    stageTotal(5);
    // Sequential on paper, but a draft without dates competes with all of
    // them: the conservative reading.
    stageOtherBookings([
      { ...otherBooking("a", day(1), day(2)), bookingAssets: [unit("unit-1")] },
      { ...otherBooking("b", day(3), day(4)), bookingAssets: [unit("unit-2")] },
      {
        ...otherBooking("req", day(4), day(5), "Trial"),
        modelRequests: [request(1)],
      },
    ]);

    const result = await measure({ from: null, to: null });

    expect(result).toMatchObject({
      reservedConcrete: 2,
      reservedViaRequest: 1,
      available: 2,
      peak: {
        at: null,
        requestedBy: [{ id: "req", name: "Trial", outstanding: 1 }],
      },
    });
  });

  it("clamps `available` to zero when reserved exceeds total", async () => {
    expect.assertions(1);
    stageTotal(2);
    stageInCustody(0);
    stageReservedConcrete(3);
    stageReservedViaRequest(2);

    const result = await getAssetModelAvailability({
      assetModelId: MODEL_ID,
      organizationId: ORG_ID,
      bookingId: BOOKING_ID,
      from,
      to,
    });

    expect(result.available).toBe(0);
  });

  it("omits the date-overlap filter when from/to are missing", async () => {
    expect.assertions(1);
    stageTotal(5);

    await getAssetModelAvailability({
      assetModelId: MODEL_ID,
      organizationId: ORG_ID,
      bookingId: BOOKING_ID,
      from: null,
      to: null,
    });

    // The pool's booking read must NOT include the `OR: [{from:...}, ...]`
    // overlap clause: non-windowed queries read ALL active bookings as
    // competing, which is the conservative reading for DRAFT bookings
    // without dates yet.
    const call = (
      db.booking.findMany as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls[0];
    // @ts-expect-error inspecting mock arg
    expect(call?.[0]?.where?.OR).toBeUndefined();
  });

  it("excludes the current booking from reservation sums", async () => {
    expect.assertions(2);
    stageTotal(0);

    await getAssetModelAvailability({
      assetModelId: MODEL_ID,
      organizationId: ORG_ID,
      bookingId: BOOKING_ID,
      from,
      to,
    });

    // The booking read must leave this booking out, and so must the rows it
    // reads per booking (they are nested under it, so the same filter).
    const bookingCall = (
      db.booking.findMany as unknown as {
        mock: {
          calls: [
            {
              where: { id?: unknown };
              select: { modelRequests: { where: { fulfilledAt?: unknown } } };
            },
          ][];
        };
      }
    ).mock.calls[0];
    expect(bookingCall?.[0]?.where?.id).toEqual({ not: BOOKING_ID });
    expect(
      bookingCall?.[0]?.select?.modelRequests?.where?.fulfilledAt
    ).toBeNull();
  });

  it("leaves archived assets out of the pool (issue #382)", async () => {
    expect.assertions(3);

    await getAssetModelAvailability({
      assetModelId: MODEL_ID,
      organizationId: ORG_ID,
      bookingId: BOOKING_ID,
      from,
      to,
    });

    // An archived unit can't be booked, so counting it would let a model
    // reservation promise a unit that check-out then refuses. The custody and
    // booking sums use the same asset set, so the subtraction stays coherent.
    const whereOf = (fn: unknown) =>
      (fn as { mock: { calls: [{ where: Record<string, unknown> }][] } }).mock
        .calls[0]?.[0]?.where;
    expect(whereOf(db.asset.groupBy)?.archivedAt).toBeNull();
    expect(
      (whereOf(db.custody.findMany)?.asset as Record<string, unknown>)
        ?.archivedAt
    ).toBeNull();
    const bookingCall = (
      db.booking.findMany as unknown as {
        mock: {
          calls: [
            {
              select: {
                bookingAssets: { where: { asset: { archivedAt: unknown } } };
              };
            },
          ][];
        };
      }
    ).mock.calls[0];
    expect(
      bookingCall?.[0]?.select?.bookingAssets?.where?.asset?.archivedAt
    ).toBeNull();
  });

  it("leaves out-of-service assets out of the pool, in all three reads", async () => {
    stageTotal(3);
    stageInCustody(0);
    stageReservedConcrete(0);
    stageReservedViaRequest(0, 0);

    await getAssetModelAvailability({
      assetModelId: MODEL_ID,
      organizationId: ORG_ID,
      bookingId: BOOKING_ID,
      from,
      to,
    });

    // An out-of-service unit can't be booked either. All three reads leave it
    // out: counted in none, it is deducted from none.
    type AssetFilter = { outOfServiceAt?: unknown };
    const firstArgs = (fn: unknown) =>
      (fn as { mock: { calls: unknown[][] } }).mock.calls[0]?.[0] as {
        where: AssetFilter & { asset?: AssetFilter };
        select?: { bookingAssets?: { where?: { asset?: AssetFilter } } };
      };
    expect(firstArgs(db.asset.groupBy).where).toMatchObject({
      outOfServiceAt: null,
    });
    expect(firstArgs(db.custody.findMany).where.asset).toMatchObject({
      outOfServiceAt: null,
    });
    expect(
      firstArgs(db.booking.findMany).select?.bookingAssets?.where?.asset
    ).toMatchObject({ outOfServiceAt: null });
  });
});

describe("measureModelPoolPeak", () => {
  const day = (d: number) =>
    new Date(`2026-11-${String(d).padStart(2, "0")}T09:00:00Z`);
  const claim = (
    id: string,
    bookingFrom: Date,
    bookingTo: Date,
    named: string[],
    outstanding = 0
  ): ModelPoolClaim => ({
    bookingId: id,
    bookingName: id,
    from: bookingFrom,
    to: bookingTo,
    named: new Set(named),
    outstanding,
  });

  it("finds the busiest instant of a window full of hand-overs", () => {
    expect.assertions(1);
    // Six rows touch the window; two units are ever out at once.
    const peak = measureModelPoolPeak(
      [
        claim("long", day(1), day(30), ["u1"]),
        claim("a", day(2), day(5), ["u2"]),
        claim("b", day(5), day(9), ["u2"]),
        claim("c", day(10), day(12), ["u3"]),
        claim("d", day(14), day(16), ["u4"]),
        claim("trial", day(20), day(25), [], 1),
      ],
      { from: day(1), to: day(30) }
    );

    expect(peak).toEqual({
      named: 2,
      requested: 0,
      at: day(2),
      requestedBy: [],
    });
  });

  it("clamps claims that start before the window to its start", () => {
    expect.assertions(1);
    const peak = measureModelPoolPeak(
      [claim("early", day(1), day(12), ["u1"], 2)],
      { from: day(10), to: day(20) }
    );

    expect(peak).toEqual({
      named: 1,
      requested: 2,
      at: day(10),
      requestedBy: [{ id: "early", name: "early", outstanding: 2 }],
    });
  });

  it("matches a per-instant recount over many overlapping claims", () => {
    expect.assertions(1);
    // Forty claims over a month: staggered starts and ends, shared units,
    // some owed units, and claims that end exactly as others begin. A naive
    // recount at every start is the reference the sweep must agree with.
    const claims: ModelPoolClaim[] = Array.from({ length: 40 }, (_, i) =>
      claim(
        `b${String(i).padStart(2, "0")}`,
        day(1 + (i % 20)),
        day(2 + ((i * 7) % 28)),
        [`u${i % 9}`, `u${(i * 5) % 11}`],
        i % 4
      )
    );
    const window = { from: day(1), to: day(29) };
    const windowFrom = window.from.getTime();
    const windowTo = window.to.getTime();
    let expected = {
      at: windowFrom,
      demand: -1,
      named: 0,
      requested: 0,
    };
    const instants = [
      windowFrom,
      ...claims.map((c) => Math.max(c.from!.getTime(), windowFrom)),
    ]
      .filter((t) => t < windowTo)
      .sort((a, b) => a - b);
    for (const t of instants) {
      const active = claims.filter(
        (c) =>
          Math.max(c.from!.getTime(), windowFrom) <= t &&
          t < Math.min(c.to!.getTime(), windowTo)
      );
      const named = new Set(active.flatMap((c) => [...c.named])).size;
      const requested = active.reduce((sum, c) => sum + c.outstanding, 0);
      if (named + requested > expected.demand) {
        expected = { at: t, demand: named + requested, named, requested };
      }
    }

    const peak = measureModelPoolPeak(claims, window);

    expect({
      at: peak.at?.getTime(),
      named: peak.named,
      requested: peak.requested,
    }).toEqual({
      at: expected.at,
      named: expected.named,
      requested: expected.requested,
    });
  });

  it("returns nothing for an empty pool", () => {
    expect.assertions(1);
    expect(measureModelPoolPeak([], { from: day(1), to: day(2) })).toEqual({
      named: 0,
      requested: 0,
      at: null,
      requestedBy: [],
    });
  });
});

describe("findModelRequestShortfallsForBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // Nothing in custody or out on other bookings; each test states its total.
    stageTotal(0);
    stageInCustody(0);
    stageReservedConcrete(0);
    stageReservedViaRequest(0);
  });

  const booking = (
    modelRequests: Array<{
      quantity: number;
      fulfilledQuantity?: number;
      fulfilledAt?: Date | null;
    }>
  ) => ({
    id: "b1",
    from: new Date("2026-10-20T09:00:00Z"),
    to: new Date("2026-10-21T09:00:00Z"),
    modelRequests: modelRequests.map((r) => ({
      assetModelId: MODEL_ID,
      quantity: r.quantity,
      fulfilledQuantity: r.fulfilledQuantity ?? 0,
      fulfilledAt: r.fulfilledAt ?? null,
      assetModel: { name: "LED Light" },
    })),
  });

  it("reports a reservation the pool can no longer fill, and by how much", async () => {
    // why: three active units of the model remain for these dates.
    stageTotal(3);

    await expect(
      findModelRequestShortfallsForBooking({
        booking: booking([{ quantity: 4 }]),
        organizationId: "org-1",
      })
    ).resolves.toEqual([
      {
        assetModelId: MODEL_ID,
        modelName: "LED Light",
        outstanding: 4,
        available: 3,
        short: 1,
      },
    ]);
  });

  it("reports nothing while the reservation fits", async () => {
    stageTotal(5);

    await expect(
      findModelRequestShortfallsForBooking({
        booking: booking([{ quantity: 4 }]),
        organizationId: "org-1",
      })
    ).resolves.toEqual([]);
  });

  it("skips reservations that are already filled", async () => {
    await expect(
      findModelRequestShortfallsForBooking({
        booking: booking([
          { quantity: 2, fulfilledQuantity: 2, fulfilledAt: new Date() },
        ]),
        organizationId: "org-1",
      })
    ).resolves.toEqual([]);
    expect(db.asset.groupBy).not.toHaveBeenCalled();
  });

  describe("measureModelRequestsForBooking", () => {
    /** Another booking that ended before `b1` starts, with `units` still out. */
    function stageLateUnits(units: number) {
      stageOtherBookings([
        {
          id: "late",
          name: "Late shoot",
          from: new Date("2026-10-01T09:00:00Z"),
          to: new Date("2026-10-02T09:00:00Z"),
          bookingAssets: Array.from({ length: units }, (_, index) => ({
            assetId: `unit-${index + 1}`,
            checkedOutAt: new Date("2026-10-01T09:00:00Z"),
            checkedInAt: null,
            asset: { assetModelId: MODEL_ID },
          })),
        },
      ]);
    }

    it("flags a reservation that fits only if the late units come back", async () => {
      expect.assertions(1);
      // Three units, one still out on a booking that should have ended: the
      // reservation of three fits the pool, but only two are on the shelf.
      stageTotal(3);
      stageLateUnits(1);

      await expect(
        measureModelRequestsForBooking({
          booking: booking([{ quantity: 3 }]),
          organizationId: "org-1",
          viewer: { seesAllBookings: true },
        })
      ).resolves.toEqual({
        shortfalls: [],
        notReturned: [
          {
            assetModelId: MODEL_ID,
            count: 1,
            bookings: [{ id: "late", name: "Late shoot", units: 1 }],
            needed: true,
          },
        ],
      });
    });

    it("says the late units are not needed when the units on the shelf cover the reservation", async () => {
      expect.assertions(1);
      stageTotal(3);
      stageLateUnits(1);

      const { notReturned } = await measureModelRequestsForBooking({
        booking: booking([{ quantity: 2 }]),
        organizationId: "org-1",
        viewer: { seesAllBookings: true },
      });

      expect(notReturned.map((entry) => entry.needed)).toEqual([false]);
    });

    it("leaves the late bookings out for a member who sees only their own", async () => {
      expect.assertions(1);
      stageTotal(3);
      stageLateUnits(1);

      const { notReturned } = await measureModelRequestsForBooking({
        booking: booking([{ quantity: 3 }]),
        organizationId: "org-1",
        viewer: { seesAllBookings: false },
      });

      expect(notReturned).toEqual([
        { assetModelId: MODEL_ID, count: 1, bookings: [], needed: true },
      ]);
    });

    it("reports no late units when every free unit is back", async () => {
      expect.assertions(1);
      stageTotal(3);
      stageOtherBookings([]);

      const { notReturned } = await measureModelRequestsForBooking({
        booking: booking([{ quantity: 3 }]),
        organizationId: "org-1",
        viewer: { seesAllBookings: true },
      });

      expect(notReturned).toEqual([]);
    });
  });
});

describe("findModelReservationsShortAfterArchive (issue #382)", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /**
   * The archive transaction's view of the pool: `total` units left active
   * after the archive, nothing in custody or out on other bookings.
   *
   * why: a client distinct from the mocked global `db` makes "the pool is
   * measured through the archive's transaction" observable, and its counts
   * make the arithmetic checkable.
   */
  function archiveTx(total: number) {
    return {
      asset: {
        groupBy: vitest
          .fn()
          .mockResolvedValue([
            { assetModelId: MODEL_ID, _count: { _all: total } },
          ]),
        // The booking holds no units of the model by name.
        findMany: vitest.fn().mockResolvedValue([]),
      },
      custody: { findMany: vitest.fn().mockResolvedValue([]) },
      booking: { findMany: vitest.fn().mockResolvedValue([]) },
    };
  }

  it("names a booking whose reservation no longer fits the shrunken pool", async () => {
    // why: one booking reserved 3 units of the model by model request.
    vitest.mocked(db.bookingModelRequest.findMany).mockResolvedValueOnce([
      {
        bookingId: "b1",
        assetModelId: MODEL_ID,
        quantity: 3,
        fulfilledQuantity: 0,
        booking: { name: "Shoot", from, to },
        assetModel: { name: "Sony A7" },
      },
    ] as never);

    const shortfalls = await findModelReservationsShortAfterArchive({
      assetModelIds: [MODEL_ID],
      organizationId: ORG_ID,
      // 2 units left once the archive lands: one short of the 3 promised.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      tx: archiveTx(2) as any,
    });

    expect(shortfalls).toEqual([
      { bookingId: "b1", bookingName: "Shoot", modelName: "Sony A7", short: 1 },
    ]);
  });

  it("reports nothing when every reservation still fits", async () => {
    // why: the same 3-unit reservation against a pool of 3.
    vitest.mocked(db.bookingModelRequest.findMany).mockResolvedValueOnce([
      {
        bookingId: "b1",
        assetModelId: MODEL_ID,
        quantity: 3,
        fulfilledQuantity: 0,
        booking: { name: "Shoot", from, to },
        assetModel: { name: "Sony A7" },
      },
    ] as never);

    const shortfalls = await findModelReservationsShortAfterArchive({
      assetModelIds: [MODEL_ID],
      organizationId: ORG_ID,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      tx: archiveTx(3) as any,
    });

    expect(shortfalls).toEqual([]);
  });
});

describe("getAssetModelAvailability — injected client", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("reads through the supplied client instead of the global db", async () => {
    // A caller deciding whether a reservation fits passes its own `tx`. If
    // these counts run on the global client they sit outside that
    // transaction — they miss its uncommitted writes and take part in none
    // of its locks, which is what let two reservations claim one pool.
    //
    // why: this stub IS the subject of the test, not a dependency stood in
    // for convenience. It has to be a client distinct from the mocked `db`
    // so "which client did the reads go to" is observable at all; the three
    // delegates below are exactly the reads the function issues, and their
    // values are chosen to make the returned arithmetic checkable
    // (7 total − 1 in custody − 2 out on another booking = 4 available).
    const client = {
      asset: {
        groupBy: vitest
          .fn()
          .mockResolvedValue([{ assetModelId: MODEL_ID, _count: { _all: 7 } }]),
      },
      custody: {
        findMany: vitest
          .fn()
          .mockResolvedValue([
            { quantity: 1, asset: { assetModelId: MODEL_ID } },
          ]),
      },
      booking: {
        findMany: vitest.fn().mockResolvedValue([
          {
            ...OTHER_BOOKING,
            bookingAssets: [
              { assetId: "unit-1", asset: { assetModelId: MODEL_ID } },
              { assetId: "unit-2", asset: { assetModelId: MODEL_ID } },
            ],
            modelRequests: [],
          },
        ]),
      },
    };

    const availability = await getAssetModelAvailability({
      assetModelId: MODEL_ID,
      organizationId: ORG_ID,
      bookingId: BOOKING_ID,
      from,
      to,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      db: client as any,
    });

    expect(client.asset.groupBy).toHaveBeenCalledTimes(1);
    expect(availability.total).toBe(7);
    expect(availability.available).toBe(4);
    // The global client must not have been consulted at all.
    expect(db.asset.groupBy).not.toHaveBeenCalled();
  });
});

describe("upsertBookingModelRequest", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    installClaimSimulator();
    // Default to a DRAFT booking so the status guard passes.
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      name: "Test",
      status: BookingStatus.DRAFT,
      from,
      to,
    });
    // why: clearAllMocks only resets call history — `mockResolvedValue`
    // implementations leak in from earlier describe blocks. Re-default the
    // pool and the "no existing row" case so each test starts from a create.
    stageTotal(0);
    stageInCustody(0);
    stageReservedConcrete(0);
    stageReservedViaRequest(0);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue(null);
    // why: the reservation guard now also asks what this booking already
    // holds by name; default to holding nothing so each test states its own.
    // @ts-expect-error mocked
    db.asset.findMany.mockResolvedValue([]);
    // @ts-expect-error mocked
    db.assetModel.findUnique.mockResolvedValue({
      id: MODEL_ID,
      name: "Dell Latitude 5550",
    });
  });

  it("stops before writing when the booking is someone else's draft under the lock", async () => {
    answerBookingAsOthersDraft();

    await expect(
      upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 1,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).rejects.toMatchObject({
      status: 403,
      message: "This booking is a draft someone else created.",
    });

    expect(db.bookingModelRequest.upsert).not.toHaveBeenCalled();
  });

  it("stops before writing when a restricted member no longer holds the booking under the lock", async () => {
    answerBookingAsHeldBySomeoneElse();

    await expect(
      upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 1,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: accessFor([OrganizationRoles.BASE]),
      })
    ).rejects.toMatchObject({
      status: 403,
      message:
        "You can only change bookings you hold, or created and can still see.",
    });

    expect(db.bookingModelRequest.upsert).not.toHaveBeenCalled();
  });

  it("counts the units the booking already holds by name against the pool", async () => {
    expect.assertions(3);
    // Three units exist and nobody else has claimed any, but this booking
    // already holds two of them by name. Reserving three more by model would
    // promise five units out of three.
    stageTotal(3);
    // @ts-expect-error mocked
    db.asset.findMany.mockResolvedValue([
      { id: "asset-held-1", assetModelId: MODEL_ID, custody: [] },
      { id: "asset-held-2", assetModelId: MODEL_ID, custody: [] },
    ]);

    const error = await upsertBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    }).catch((cause) => cause);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.message).toContain("Only 1 can be reserved in this window.");
    expect(db.bookingModelRequest.upsert).not.toHaveBeenCalled();
  });

  it("does not count a held unit a custodian has, which the pool already deducted", async () => {
    expect.assertions(2);
    // Two units, one of them in a custodian's hands and named by this
    // booking. The pool already subtracted it, so naming it takes nothing.
    stageTotal(2);
    stageInCustody(1);
    // @ts-expect-error mocked
    db.asset.findMany.mockResolvedValue([
      { id: "asset-held-1", assetModelId: MODEL_ID, custody: [{ id: "c-1" }] },
    ]);

    await expect(
      upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 1,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).resolves.toBeDefined();
    expect(db.bookingModelRequest.upsert).toHaveBeenCalled();
  });

  it("locks the model pool before it measures availability", async () => {
    expect.assertions(2);
    stageTotal(5);

    await upsertBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    // Measuring a pool nobody has claimed is the race: two callers read the
    // same free count and both commit. Order is the assertion, not merely
    // that both happened.
    const lockOrder = (db.$queryRaw as ReturnType<typeof vitest.fn>).mock
      .invocationCallOrder[0];
    const readOrder = (db.asset.groupBy as ReturnType<typeof vitest.fn>).mock
      .invocationCallOrder[0];

    expect(lockOrder).toBeDefined();
    expect(lockOrder).toBeLessThan(readOrder);
  });

  it("locks this booking's reservation row before it reads it", async () => {
    expect.assertions(2);
    stageTotal(10);
    // The scenario, not incidental data: ten units promised and eight
    // already on the booking is the state a concurrent scan can move under
    // the reader's feet, so it is what makes the ordering below matter.
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      quantity: 10,
      fulfilledQuantity: 8,
      fulfilledAt: null,
    });

    await upsertBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 9,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    // Everything this function decides — the floor, whether the write is a
    // reduction, the completion stamp — comes off that read. Taken without
    // the row lock it is a pre-write snapshot, and a scan committing between
    // the read and the write lands `fulfilledQuantity` above `quantity`.
    // The pool lock cannot stand in: a scan that fits inside the
    // reservation's own remaining count never takes one (see the early
    // `continue` in `assertModelUnitsNotReservedElsewhere`).
    const rowLock = lockOn("BookingModelRequest");
    const readOrder = (
      db.bookingModelRequest.findUnique as unknown as FindUniqueRequestMock
    ).mock.invocationCallOrder[0];

    expect(rowLock).toBeDefined();
    expect(rowLock!.order).toBeLessThan(readOrder);
  });

  it("takes the pool lock before the reservation row lock", async () => {
    expect.assertions(1);
    stageTotal(10);

    await upsertBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    // Assignment takes these two in this order (pool locks first in
    // `assertModelUnitsNotReservedElsewhere`, then the row via its claim
    // UPDATE). Taking them the other way round here is a lock-order
    // inversion, which is a deadlock rather than a wrong answer.
    expect(lockOn("AssetModel")!.order).toBeLessThan(
      lockOn("BookingModelRequest")!.order
    );
  });

  it("scopes the reservation row lock to this booking and model", async () => {
    expect.assertions(1);
    stageTotal(10);

    await upsertBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    expect(lockOn("BookingModelRequest")!.values).toEqual([
      BOOKING_ID,
      MODEL_ID,
    ]);
  });

  it("scopes the lock to the caller's workspace", async () => {
    expect.assertions(2);
    stageTotal(5);

    await upsertBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 1,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    // A foreign-org model id must match zero rows rather than take a real
    // lock on another tenant's row — the same rule the asset lock follows.
    const [strings, ...values] = (
      db.$queryRaw as ReturnType<typeof vitest.fn>
    ).mock.calls.find(([sql]) =>
      (sql as TemplateStringsArray).join("").includes('"AssetModel"')
    )!;
    expect((strings as TemplateStringsArray).join("?")).toContain(
      '"organizationId"'
    );
    expect(values).toEqual([MODEL_ID, ORG_ID]);
  });

  it("refuses a model that is not in the caller's workspace", async () => {
    expect.assertions(2);
    // The org-scoped lock matches nothing for a foreign model id.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (db.$queryRaw as any).mockResolvedValue([]);

    await expect(
      upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: "model-from-another-org",
        quantity: 1,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).rejects.toThrow(ShelfError);

    // Refused before any pool measurement happens.
    expect(db.asset.groupBy).not.toHaveBeenCalled();
  });

  it("creates the row when quantity is within availability", async () => {
    expect.assertions(2);
    stageTotal(5);

    await upsertBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    expect(db.bookingModelRequest.upsert).toHaveBeenCalledWith({
      where: {
        bookingId_assetModelId: {
          bookingId: BOOKING_ID,
          assetModelId: MODEL_ID,
        },
      },
      create: {
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 3,
      },
      // Post-audit-trail schema: update also nulls `fulfilledAt` when
      // quantity rises above fulfilledQuantity (which is 0 for a fresh
      // row — existing is undefined, so existingFulfilled defaults to 0).
      update: { quantity: 3, fulfilledAt: null },
    });
    // A new model reservation asks for more than an approval covered.
    expect(applyRequestGrowthRule).toHaveBeenCalledWith(expect.anything(), {
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      actorUserId: USER_ID,
    });
  });

  it("refuses the whole write when the growth rule refuses it", async () => {
    // why: a requester asking for more on a booking already out is refused
    // inside the transaction, so no extra reservation exists to check out.
    stageTotal(5);
    vitest.mocked(applyRequestGrowthRule).mockRejectedValueOnce(
      new ShelfError({
        cause: null,
        label: "Booking",
        status: 400,
        message:
          "Ask someone who can approve bookings to add it, or make a new booking request for the extra items.",
      })
    );

    await expect(
      upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 3,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).rejects.toThrow(/make a new booking request/);
  });

  it("rejects over-reservation when quantity > available", async () => {
    expect.assertions(2);
    stageTotal(2);

    await expect(
      upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 5,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).rejects.toThrow(ShelfError);
    expect(db.bookingModelRequest.upsert).not.toHaveBeenCalled();
  });

  it("releases units that never turned up, on an ONGOING booking", async () => {
    expect.assertions(1);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      name: "Test",
      status: BookingStatus.ONGOING,
      from,
      to,
    });
    stageTotal(10);
    // Ten promised, eight collected and taken out — the other two are still
    // on the shelf and the booking is never getting them.
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      quantity: 10,
      fulfilledQuantity: 8,
      fulfilledAt: null,
    });
    // @ts-expect-error mocked
    db.asset.findMany.mockResolvedValue(
      Array.from({ length: 8 }, (_, index) => ({
        id: `asset-out-${index}`,
        assetModelId: MODEL_ID,
        custody: [],
      }))
    );

    await upsertBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 8,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    expect(db.bookingModelRequest.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ quantity: 8 }),
      })
    );
  });

  it("adjusts the reservation on an OVERDUE booking", async () => {
    expect.assertions(1);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      name: "Test",
      status: BookingStatus.OVERDUE,
      from,
      to,
    });
    stageTotal(10);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      quantity: 5,
      fulfilledQuantity: 0,
      fulfilledAt: null,
    });

    await upsertBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 2,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    expect(db.bookingModelRequest.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ quantity: 2 }),
      })
    );
  });

  it("lets a reservation come down even when the pool no longer covers it", async () => {
    expect.assertions(2);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      name: "Test",
      status: BookingStatus.ONGOING,
      from,
      to,
    });
    // The workspace now owns fewer units of this model than the booking is
    // holding — assets were retired, or moved into custody, after it went out.
    stageTotal(2);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      quantity: 10,
      fulfilledQuantity: 8,
      fulfilledAt: null,
    });
    // @ts-expect-error mocked
    db.asset.findMany.mockResolvedValue(
      Array.from({ length: 8 }, (_, index) => ({
        id: `asset-out-${index}`,
        assetModelId: MODEL_ID,
        custody: [],
      }))
    );

    // Measuring the pool would refuse this at every quantity, stranding the
    // two unassigned units on the booking for good. Giving units back can
    // never need headroom.
    await upsertBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 8,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    expect(db.bookingModelRequest.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ quantity: 8 }),
      })
    );
    // Asking for less keeps any approval.
    expect(applyRequestGrowthRule).not.toHaveBeenCalled();
  });

  it("refuses to drop a live booking's reservation below the units already assigned", async () => {
    expect.assertions(2);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      name: "Test",
      status: BookingStatus.ONGOING,
      from,
      to,
    });
    stageTotal(10);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      quantity: 10,
      fulfilledQuantity: 8,
      fulfilledAt: null,
    });

    // Eight units are on the booking. Reserving five would claim fewer units
    // than the booking is already holding.
    await expect(
      upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 5,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).rejects.toThrow(ShelfError);
    expect(db.bookingModelRequest.upsert).not.toHaveBeenCalled();
  });

  it.each([
    BookingStatus.COMPLETE,
    BookingStatus.CANCELLED,
    BookingStatus.ARCHIVED,
  ])("rejects edits once the booking is %s", async (status) => {
    expect.assertions(2);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      name: "Test",
      status,
      from,
      to,
    });
    stageTotal(10);

    await expect(
      upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 1,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).rejects.toThrow(ShelfError);
    expect(db.bookingModelRequest.upsert).not.toHaveBeenCalled();
  });

  it("rejects a non-positive quantity", async () => {
    expect.assertions(2);

    await expect(
      upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 0,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).rejects.toThrow(ShelfError);
    expect(db.bookingModelRequest.upsert).not.toHaveBeenCalled();
  });

  it("rejects a non-integer or sub-1 quantity before opening a transaction", async () => {
    expect.assertions(3);

    await expect(
      upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 0,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).rejects.toThrow(/positive integer/i);

    await expect(
      upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 1.5,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).rejects.toThrow(/positive integer/i);

    // why: the guard belongs in front of the transaction, not inside it.
    // Opening one to reject input that was never going to succeed takes the
    // pool lock — and holds every other reservation on that model behind it —
    // for a write that never happens.
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  describe("activity events", () => {
    it("records BOOKING_MODEL_REQUESTED when the reservation is created", async () => {
      expect.assertions(2);
      stageTotal(5);

      await upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 3,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      });

      // The AssetModel is carried in `meta` — `ActivityEvent` has no
      // assetModelId column, so without this the event cannot say WHICH
      // model was committed to.
      expect(eventsOfAction("BOOKING_MODEL_REQUESTED")).toEqual([
        expect.objectContaining({
          entityType: "BOOKING",
          entityId: BOOKING_ID,
          bookingId: BOOKING_ID,
          actorUserId: USER_ID,
          meta: {
            assetModelId: MODEL_ID,
            assetModelName: "Dell Latitude 5550",
            quantity: 3,
          },
        }),
      ]);
      // A create is not a field change.
      expect(eventsOfAction("BOOKING_MODEL_REQUEST_CHANGED")).toEqual([]);
    });

    it("records a quantity field-change (not an umbrella event) when the reservation is edited", async () => {
      expect.assertions(2);
      stageTotal(10);
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue({
        quantity: 3,
        fulfilledQuantity: 0,
        fulfilledAt: null,
      });
      // The row exists, so the upsert runs its UPDATE branch — signal it
      // via the timestamps the service's `wasCreated` inspects.
      // @ts-expect-error mocked
      db.bookingModelRequest.upsert.mockResolvedValueOnce({
        id: "req-1",
        bookingId: "booking-1",
        assetModelId: "model-1",
        quantity: 3,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      });

      await upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 5,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      });

      // field/fromValue/toValue is what makes "who changed 3 → 5, and when?"
      // answerable without parsing note prose.
      expect(eventsOfAction("BOOKING_MODEL_REQUEST_CHANGED")).toEqual([
        expect.objectContaining({
          field: "quantity",
          fromValue: 3,
          toValue: 5,
          bookingId: BOOKING_ID,
          meta: {
            assetModelId: MODEL_ID,
            assetModelName: "Dell Latitude 5550",
          },
        }),
      ]);
      // Editing an existing row is not a new commitment.
      expect(eventsOfAction("BOOKING_MODEL_REQUESTED")).toEqual([]);
    });

    it("records a change, not a duplicate REQUESTED, when it loses a create race", async () => {
      expect.assertions(2);
      stageTotal(10);
      // The pre-upsert read saw nothing (findUnique default: null), but a
      // concurrent transaction created the row first: the upsert serialized
      // on the unique constraint and ran its UPDATE branch. The result's
      // distinct timestamps are the only truthful signal.
      // @ts-expect-error mocked
      db.bookingModelRequest.upsert.mockResolvedValueOnce({
        id: "req-1",
        bookingId: "booking-1",
        assetModelId: "model-1",
        quantity: 5,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      });

      await upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 5,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      });

      // The transition is recorded (fromValue unknowable → null), and no
      // second "requested" event pads the audit trail.
      expect(eventsOfAction("BOOKING_MODEL_REQUEST_CHANGED")).toEqual([
        expect.objectContaining({ field: "quantity", toValue: 5 }),
      ]);
      expect(eventsOfAction("BOOKING_MODEL_REQUESTED")).toEqual([]);
    });

    it("preserves the original fulfilledAt when an unchanged quantity is re-saved", async () => {
      expect.assertions(2);
      const originallyFulfilledAt = new Date("2026-05-02T10:00:00Z");
      stageTotal(10);
      // Already complete: 3 reserved, 3 scanned in, stamped back in May.
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue({
        quantity: 3,
        fulfilledQuantity: 3,
        fulfilledAt: originallyFulfilledAt,
      });
      // The row exists, so the upsert runs its UPDATE branch — signal it
      // via the timestamps the service's `wasCreated` inspects.
      // @ts-expect-error mocked
      db.bookingModelRequest.upsert.mockResolvedValueOnce({
        id: "req-1",
        bookingId: "booking-1",
        assetModelId: "model-1",
        quantity: 3,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      });

      await upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 3,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      });

      const updateData = (
        db.bookingModelRequest.upsert as ReturnType<typeof vitest.fn>
      ).mock.calls[0]?.[0]?.update;

      // Re-saving an unchanged quantity is not a new fulfilment. Stamping
      // now() again would rewrite the only record of when the reservation
      // actually completed.
      expect(updateData.fulfilledAt).toBe(originallyFulfilledAt);
      // And the row never leaves the fulfilled state, so nothing changed.
      expect(recordedEvents()).toEqual([]);
    });

    it("records nothing when the submitted quantity is unchanged", async () => {
      expect.assertions(1);
      stageTotal(10);
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue({
        quantity: 3,
        fulfilledQuantity: 0,
        fulfilledAt: null,
      });
      // The row exists, so the upsert runs its UPDATE branch — signal it
      // via the timestamps the service's `wasCreated` inspects.
      // @ts-expect-error mocked
      db.bookingModelRequest.upsert.mockResolvedValueOnce({
        id: "req-1",
        bookingId: "booking-1",
        assetModelId: "model-1",
        quantity: 3,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      });

      await upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 3,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      });

      // A re-save that changes no field must not pad the audit trail.
      expect(recordedEvents()).toEqual([]);
    });

    it("records quantity and fulfilledAt as separate events when an edit closes the request out", async () => {
      expect.assertions(3);
      stageTotal(10);
      // Three of five units already scanned in; the operator edits down to 3
      // to close the reservation out.
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue({
        quantity: 5,
        fulfilledQuantity: 3,
        fulfilledAt: null,
      });
      // The row exists, so the upsert runs its UPDATE branch — signal it
      // via the timestamps the service's `wasCreated` inspects.
      // @ts-expect-error mocked
      db.bookingModelRequest.upsert.mockResolvedValueOnce({
        id: "req-1",
        bookingId: "booking-1",
        assetModelId: "model-1",
        quantity: 3,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      });

      await upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 3,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      });

      // Two fields moved, so two events — one umbrella "request updated" row
      // would make either change uncountable (record-event-payload-shapes).
      const changes = eventsOfAction("BOOKING_MODEL_REQUEST_CHANGED");
      expect(changes.map((event) => event.field)).toEqual([
        "quantity",
        "fulfilledAt",
      ]);
      expect(changes[0]).toEqual(
        expect.objectContaining({ fromValue: 5, toValue: 3 })
      );
      // Closing out by editing the quantity down is the one fulfilment path
      // with no scan behind it — nothing else in the trail would record it.
      expect(typeof changes[1].toValue).toBe("string");
    });

    it("records the release and closes the request out on a live booking", async () => {
      expect.assertions(3);
      // @ts-expect-error mocked
      db.booking.findUnique.mockResolvedValue({
        id: BOOKING_ID,
        name: "Test",
        status: BookingStatus.ONGOING,
        from,
        to,
      });
      stageTotal(10);
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue({
        quantity: 10,
        fulfilledQuantity: 8,
        fulfilledAt: null,
      });
      // @ts-expect-error mocked
      db.bookingModelRequest.upsert.mockResolvedValueOnce({
        id: "req-1",
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 8,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      });

      await upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 8,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      });

      const changes = eventsOfAction("BOOKING_MODEL_REQUEST_CHANGED");
      expect(changes.map((event) => event.field)).toEqual([
        "quantity",
        "fulfilledAt",
      ]);
      expect(changes[0]).toEqual(
        expect.objectContaining({ fromValue: 10, toValue: 8 })
      );
      // The activity feed has to state what the booking no longer owes, or
      // the two released units just vanish from its history.
      const content = (
        createSystemBookingNote as unknown as {
          mock: { calls: Array<[{ content: string }]> };
        }
      ).mock.calls[0][0].content;
      expect(content).toContain("from **10** to **8**");
    });

    it("records no event when the reservation is rejected", async () => {
      expect.assertions(2);
      stageTotal(2);

      await expect(
        upsertBookingModelRequest({
          bookingId: BOOKING_ID,
          assetModelId: MODEL_ID,
          quantity: 5,
          organizationId: ORG_ID,
          userId: USER_ID,
          access: ADMIN_ACCESS,
        })
      ).rejects.toThrow(ShelfError);
      // The event lives inside the transaction, so a rejected reservation
      // leaves no trace claiming it happened.
      expect(db.activityEvent.create).not.toHaveBeenCalled();
    });

    it("supplies the actor snapshot rather than re-reading the user inside the transaction", async () => {
      expect.assertions(2);
      stageTotal(5);

      await upsertBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 3,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      });

      expect(db.activityEvent.create).toHaveBeenCalled();
      // `recordEvent` only reads the user when the caller omits the snapshot.
      // A call here means a redundant read crept back into the tx window.
      expect(db.user.findUnique).not.toHaveBeenCalled();
    });
  });

  it("keeps a URL-shaped asset-model name inside a name tag", async () => {
    stageTotal(5);
    // @ts-expect-error mocked
    db.assetModel.findUnique.mockResolvedValue({
      id: MODEL_ID,
      name: URL_SHAPED_VALUE,
    });

    await upsertBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    const content = (
      createSystemBookingNote as unknown as {
        mock: { calls: Array<[{ content: string }]> };
      }
    ).mock.calls[0][0].content;
    expectValueOnlyInTag(content, URL_SHAPED_VALUE, ["name"]);
  });

  it("cannot be used to inject a live Markdoc tag via the asset-model name", async () => {
    expect.assertions(3);
    stageTotal(5);
    // AssetModel.name is free-form user input and lands in the note as
    // literal text, so a raw `{% … %}` splice would be a stored XSS.
    // @ts-expect-error mocked
    db.assetModel.findUnique.mockResolvedValue({
      id: MODEL_ID,
      name: 'Dell{% link to="javascript:alert(document.cookie)" text="x" /%}',
    });

    await upsertBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    const content = (
      createSystemBookingNote as unknown as {
        mock: { calls: Array<[{ content: string }]> };
      }
    ).mock.calls[0][0].content;

    // Parse it exactly as the feed does. Pin the count first: `every`
    // is vacuously true on an empty array, so without this a change that
    // stopped emitting our own tags would leave both guards below asserting
    // nothing. One actor link and the `name` tag carrying the model name.
    const tags = markdocTagsIn(content);
    expect(tags.map((node) => node.tag)).toEqual(["link", "name"]);
    // The model name stays inert text inside its `name` tag...
    expect(tags[1].attributes.text).not.toContain("{%");
    // ...and none of them may point anywhere the attacker chose.
    expect(
      tags.every(
        (node) => !/^javascript:/i.test(String(node.attributes?.to ?? ""))
      )
    ).toBe(true);
  });
});

describe("upsertBookingModelRequests", () => {
  const SECOND_MODEL_ID = "model-2";
  const MODEL_NAME = "Dell Latitude 5550";
  const SECOND_MODEL_NAME = "Arterial Puncture Simulator";

  /** One call to the reservation upsert, as the write core issues it. */
  type UpsertArgs = {
    where: { bookingId_assetModelId: { assetModelId: string } };
    create: { quantity: number };
  };

  /** Quantities actually written, in write order. */
  function writtenQuantities() {
    return (
      db.bookingModelRequest.upsert as unknown as {
        mock: { calls: Array<[UpsertArgs]> };
      }
    ).mock.calls.map(([args]) => ({
      assetModelId: args.where.bookingId_assetModelId.assetModelId,
      quantity: args.create.quantity,
    }));
  }

  /**
   * Stages what the booking already reserves of each model.
   *
   * why: several reads in this module share this spy and ask it different
   * questions — what OTHER bookings are still owed, what this booking is
   * still owed, and (here) what it currently reserves. Only the last omits
   * `fulfilledAt`, so the stub routes on the `where` rather than answering
   * all three from one `mockResolvedValue`. Implementations also outlive
   * `clearAllMocks`, so a blanket one would follow this block into the next.
   */
  function stageExistingReservations(
    rows: Array<{ assetModelId: string; quantity: number }>
  ) {
    (
      db.bookingModelRequest.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation((args?: { where?: { fulfilledAt?: unknown } }) =>
      Promise.resolve(args?.where?.fulfilledAt === undefined ? rows : [])
    );
  }

  beforeEach(() => {
    vitest.clearAllMocks();
    installClaimSimulator();
    // Default to a DRAFT booking so the status guard passes.
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      name: "Test",
      status: BookingStatus.DRAFT,
      from,
      to,
    });
    // why: clearAllMocks only resets call history — `mockResolvedValue`
    // implementations leak in from earlier describe blocks. Re-default the
    // pool, the reads and the write so each test states its own scenario.
    // Twelve units of every model, nobody else claiming any: enough headroom
    // that a test refusing a write is refusing it for the reason it names.
    stageTotal(12);
    stageInCustody(0);
    stageReservedConcrete(0);
    stageReservedViaRequest(0);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue(null);
    // why: the reservation guard also asks what this booking already holds by
    // name; default to holding nothing so each test states its own.
    // @ts-expect-error mocked
    db.asset.findMany.mockResolvedValue([]);
    // why: a batch names several models, and each write resolves its own —
    // one fixed row would let a two-model test measure the same model twice.
    (
      db.assetModel.findUnique as ReturnType<typeof vitest.fn>
    ).mockImplementation((args: { where: { id: string } }) =>
      Promise.resolve({
        id: args.where.id,
        name:
          args.where.id === SECOND_MODEL_ID ? SECOND_MODEL_NAME : MODEL_NAME,
      })
    );
    stageExistingReservations([]);
    // why: the write core reads `createdAt`/`updatedAt` off the row it wrote
    // to tell a create from an update, so the stub answers with the row each
    // call asked for. Equal timestamps = the CREATE branch ran.
    (
      db.bookingModelRequest.upsert as ReturnType<typeof vitest.fn>
    ).mockImplementation((args: UpsertArgs) =>
      Promise.resolve({
        id: `req-${args.where.bookingId_assetModelId.assetModelId}`,
        bookingId: BOOKING_ID,
        assetModelId: args.where.bookingId_assetModelId.assetModelId,
        quantity: args.create.quantity,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      })
    );
  });

  it("stops before writing when the booking is someone else's draft under the lock", async () => {
    answerBookingAsOthersDraft();

    await expect(
      upsertBookingModelRequests({
        bookingId: BOOKING_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
        additions: [{ assetModelId: MODEL_ID, quantity: 3 }],
      })
    ).rejects.toMatchObject({
      status: 403,
      message: "This booking is a draft someone else created.",
    });

    expect(writtenQuantities()).toEqual([]);
  });

  it("adds to an existing reservation instead of replacing it", async () => {
    expect.assertions(1);
    // The write it delegates to takes a NEW TARGET, not a delta. A booking
    // already reserving 5 that is asked to add 3 must end at 8: sending 3
    // would cut the reservation, and the write would still succeed, so
    // nothing anywhere would report it.
    stageExistingReservations([{ assetModelId: MODEL_ID, quantity: 5 }]);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      quantity: 5,
      fulfilledQuantity: 0,
      fulfilledAt: null,
    });

    await upsertBookingModelRequests({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      additions: [{ assetModelId: MODEL_ID, quantity: 3 }],
    });

    expect(writtenQuantities()).toEqual([
      { assetModelId: MODEL_ID, quantity: 8 },
    ]);
  });

  it("takes both locks before reading the quantities it sums onto", async () => {
    stageExistingReservations([{ assetModelId: MODEL_ID, quantity: 5 }]);

    await upsertBookingModelRequests({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      additions: [{ assetModelId: MODEL_ID, quantity: 3 }],
    });

    // The read is the operand of the absolute target, so it has to happen
    // under the locks that hold until commit. Taken after them, it is a READ
    // COMMITTED snapshot a competing transaction can supersede: two callers
    // each adding 3 to a booking holding 5 would both target 8, and the write
    // that lands second takes the reduction path, so the lost units are never
    // reported. Asserted as an ordering rather than a call count, which is why
    // `rawStatements` exposes `order`.
    const poolLock = lockOn("AssetModel");
    const rowLock = lockOn("BookingModelRequest");
    const readOrder = (
      db.bookingModelRequest.findMany as ReturnType<typeof vitest.fn>
    ).mock.invocationCallOrder[0];

    expect(poolLock).toBeDefined();
    expect(rowLock).toBeDefined();
    expect(poolLock!.order).toBeLessThan(readOrder);
    expect(rowLock!.order).toBeLessThan(readOrder);
  });

  it("writes the addition as-is when the model is not reserved yet", async () => {
    expect.assertions(1);

    await upsertBookingModelRequests({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      additions: [{ assetModelId: SECOND_MODEL_ID, quantity: 4 }],
    });

    expect(writtenQuantities()).toEqual([
      { assetModelId: SECOND_MODEL_ID, quantity: 4 },
    ]);
  });

  it("sums repeated entries for the same model into one write", async () => {
    expect.assertions(1);
    stageExistingReservations([{ assetModelId: MODEL_ID, quantity: 2 }]);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      quantity: 2,
      fulfilledQuantity: 0,
      fulfilledAt: null,
    });

    await upsertBookingModelRequests({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      additions: [
        { assetModelId: MODEL_ID, quantity: 3 },
        { assetModelId: MODEL_ID, quantity: 1 },
      ],
    });

    // Both entries land in one write. Written separately, the second target
    // would be computed from the same pre-batch quantity as the first and
    // would replace it rather than add to it.
    expect(writtenQuantities()).toEqual([
      { assetModelId: MODEL_ID, quantity: 6 },
    ]);
  });

  it("aborts the whole batch when one model does not fit", async () => {
    expect.assertions(6);
    // All-or-nothing: a half-applied batch leaves the user to work out which
    // half landed, which is worse than a clear failure. Twelve units exist,
    // so the second model's 99 cannot fit — the pool guard refuses it after
    // the first model has already been written.
    const error = await upsertBookingModelRequests({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      additions: [
        { assetModelId: MODEL_ID, quantity: 1 },
        { assetModelId: SECOND_MODEL_ID, quantity: 99 },
      ],
    }).catch((cause) => cause);

    // The failure names the model that was short and stays a 4xx: that
    // message is what the dialog shows, and what the user acts on.
    expect(error).toBeInstanceOf(ShelfError);
    expect(error.status).toBe(400);
    expect(error.message).toContain(`Cannot reserve 99 × ${SECOND_MODEL_NAME}`);
    // The title is what the dialog and the toast head the message with. Left
    // off, both fall back to "Oops! Something went wrong", which blames Shelf
    // for a fact about the pool the user is asking from.
    expect(error.title).toBe("Not enough units");

    // The first model's write was already issued when the second was
    // refused — which is exactly why the batch has to be one transaction.
    expect(writtenQuantities()).toEqual([
      { assetModelId: MODEL_ID, quantity: 1 },
    ]);
    // The mocked client commits everything it is handed, so "nothing was
    // written" is asserted as the thing that makes the rollback happen:
    // every write went into ONE interactive transaction, and it threw.
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it("rejects an empty addition list before opening a transaction", async () => {
    expect.assertions(2);

    await expect(
      upsertBookingModelRequests({
        bookingId: BOOKING_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
        additions: [],
      })
    ).rejects.toThrow(/at least one/i);

    // why: opening a transaction to reject input holds locks for a request
    // that was never going to succeed.
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("rejects a non-integer or sub-1 addition before opening a transaction", async () => {
    expect.assertions(3);

    await expect(
      upsertBookingModelRequests({
        bookingId: BOOKING_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
        additions: [{ assetModelId: MODEL_ID, quantity: 0 }],
      })
    ).rejects.toThrow(/positive integer/i);

    await expect(
      upsertBookingModelRequests({
        bookingId: BOOKING_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
        additions: [{ assetModelId: MODEL_ID, quantity: 1.5 }],
      })
    ).rejects.toThrow(/positive integer/i);

    // The write it delegates to takes the quantity as already checked, so a
    // fractional or zero target would reach the database unexamined.
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  /**
   * One addition per model, `count` models, every quantity 1.
   *
   * Sized off the exported limit rather than a literal, so raising or lowering
   * the limit moves these cases with it instead of leaving them asserting a
   * number the service no longer uses.
   */
  function additionsForModels(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      assetModelId: `batch-model-${index}`,
      quantity: 1,
    }));
  }

  it("refuses a batch over the model limit before opening a transaction", async () => {
    expect.assertions(4);

    const error = await upsertBookingModelRequests({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      additions: additionsForModels(MAX_MODELS_PER_RESERVATION_BATCH + 1),
    }).catch((cause) => cause);

    expect(error).toBeInstanceOf(ShelfError);
    // A 4xx the dialog renders beside the rows, not a 500 that reaches Sentry:
    // an oversized selection is a user decision, not a fault.
    expect(error.status).toBe(400);
    // The message has to carry the limit and the count, because the operator's
    // only way forward is to select fewer and they need to know how many fewer.
    expect(error.message).toContain(
      `at most ${MAX_MODELS_PER_RESERVATION_BATCH} models`
    );
    // The point of the guard. Every model costs fourteen statements inside the
    // one interactive transaction the batch commits in, and a batch that runs
    // past the budget aborts with P2028 after doing all of that work: the
    // selection was valid, the pool had the units, and nothing was reserved.
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("accepts a batch at exactly the model limit", async () => {
    expect.assertions(2);

    const { requests } = await upsertBookingModelRequests({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      additions: additionsForModels(MAX_MODELS_PER_RESERVATION_BATCH),
    });

    // The limit is inclusive: a cap that refused the number it advertises
    // would leave the message telling the operator to do something it rejects.
    expect(requests).toHaveLength(MAX_MODELS_PER_RESERVATION_BATCH);
    expect(writtenQuantities()).toHaveLength(MAX_MODELS_PER_RESERVATION_BATCH);
  });

  it("counts distinct models against the limit, not submitted entries", async () => {
    expect.assertions(1);

    // why: the folded target is larger than the block's default pool of 12, so
    // without this the pool guard refuses the batch and the test would pass on
    // the wrong refusal. Enough units that the only thing left to refuse it is
    // the limit under test.
    stageTotal(100);

    // Well past the limit in entries, one model in writes. Repeats are summed
    // into a single write before the transaction opens, so they cost the
    // transaction nothing extra and must not be what the limit measures.
    await upsertBookingModelRequests({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      additions: Array.from(
        { length: MAX_MODELS_PER_RESERVATION_BATCH + 5 },
        () => ({ assetModelId: MODEL_ID, quantity: 1 })
      ),
    });

    expect(writtenQuantities()).toEqual([
      {
        assetModelId: MODEL_ID,
        quantity: MAX_MODELS_PER_RESERVATION_BATCH + 5,
      },
    ]);
  });

  it("runs the batch on a raised transaction budget, not Prisma's default", async () => {
    expect.assertions(2);

    await upsertBookingModelRequests({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      additions: [{ assetModelId: MODEL_ID, quantity: 1 }],
    });

    // The limit alone cannot bound this transaction. Two of the availability
    // aggregates filter through the model's `Asset` relation, so their cost
    // nests over that model's units and each unit's booking rows: workspace
    // data, not anything the caller passes. Capping the number of models says
    // nothing about the cost of one, so the budget has to be stated.
    expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
      timeout: RESERVATION_BATCH_TX_TIMEOUT_MS,
    });
    // Prisma's default is five seconds, meant for a single write. Reverting to
    // it silently puts a multi-model loop back on a single-write budget.
    expect(RESERVATION_BATCH_TX_TIMEOUT_MS).toBeGreaterThan(5_000);
  });
});

describe("reserveModelsUpToAvailability", () => {
  /** One call to the reservation upsert, as the write core issues it. */
  type UpsertArgs = {
    where: { bookingId_assetModelId: { assetModelId: string } };
    create: { quantity: number };
  };

  /** Quantities actually written, in write order. */
  function writtenQuantities() {
    return (
      db.bookingModelRequest.upsert as unknown as {
        mock: { calls: Array<[UpsertArgs]> };
      }
    ).mock.calls.map(([args]) => ({
      assetModelId: args.where.bookingId_assetModelId.assetModelId,
      quantity: args.create.quantity,
    }));
  }

  /** `count` model ids that sort in the order they are numbered. */
  const modelIds = (count: number) =>
    Array.from(
      { length: count },
      (_, i) => `model-${String(i + 1).padStart(2, "0")}`
    );

  beforeEach(() => {
    vitest.clearAllMocks();
    installClaimSimulator();
    // why: the batch locks every model it names in one statement, which the
    // shared stub answers with a single row. Answer it with enough rows for a
    // full batch so the lock reads as "every model is in this workspace".
    const claim = vitest.mocked(db.$queryRaw).getMockImplementation()!;
    vitest
      .mocked(db.$queryRaw)
      .mockImplementation(((strings: TemplateStringsArray, ...rest: never[]) =>
        Array.isArray(strings) && strings.join("").includes('"AssetModel"')
          ? Promise.resolve(
              Array.from(
                { length: MAX_MODELS_PER_RESERVATION_BATCH },
                (_, i) => ({ id: `locked-${i}` })
              )
            )
          : claim(strings, ...rest)) as never);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      name: "Copy",
      status: BookingStatus.DRAFT,
      from,
      to,
    });
    stageTotal(12);
    stageInCustody(0);
    stageReservedConcrete(0);
    stageReservedViaRequest(0);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue(null);
    // @ts-expect-error mocked
    db.asset.findMany.mockResolvedValue([]);
    // why: the report names each model, and every model asked about is in
    // the workspace unless a test says otherwise.
    vitest
      .mocked(db.assetModel.findMany)
      .mockImplementation(((args: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          args.where.id.in.map((id) => ({ id, name: `Model ${id}` }))
        )) as never);
    vitest.mocked(db.assetModel.findUnique).mockImplementation(((args: {
      where: { id: string };
    }) =>
      Promise.resolve({
        id: args.where.id,
        name: `Model ${args.where.id}`,
      })) as never);
    // why: the write core tells a create from an update by the timestamps of
    // the row it wrote; equal ones mean the create branch ran.
    vitest.mocked(db.bookingModelRequest.upsert).mockImplementation(((
      args: UpsertArgs
    ) =>
      Promise.resolve({
        id: `req-${args.where.bookingId_assetModelId.assetModelId}`,
        bookingId: BOOKING_ID,
        assetModelId: args.where.bookingId_assetModelId.assetModelId,
        quantity: args.create.quantity,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      })) as never);
  });

  it("stops before writing when the booking is someone else's draft under the lock", async () => {
    answerBookingAsOthersDraft();

    // A refused batch is reported back as unreserved rather than thrown: the
    // caller (a duplicate) has already committed its copy.
    const reduced = await reserveModelsUpToAvailability({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      requested: [{ assetModelId: MODEL_ID, quantity: 3 }],
    });

    expect(reduced).toEqual([
      expect.objectContaining({
        assetModelId: MODEL_ID,
        reserved: 0,
        failed: true,
      }),
    ]);

    expect(writtenQuantities()).toEqual([]);
  });

  it("reserves in full what fits and reports nothing", async () => {
    const reduced = await reserveModelsUpToAvailability({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      requested: [{ assetModelId: MODEL_ID, quantity: 3 }],
    });

    expect(writtenQuantities()).toEqual([
      { assetModelId: MODEL_ID, quantity: 3 },
    ]);
    expect(reduced).toEqual([]);
  });

  it("caps a model at what the window has free and reports it", async () => {
    // Four free, eight on another booking: asking for ten reserves the four.
    stageTotal(12);
    stageReservedConcrete(8);

    const reduced = await reserveModelsUpToAvailability({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      requested: [{ assetModelId: MODEL_ID, quantity: 10 }],
    });

    expect(writtenQuantities()).toEqual([
      { assetModelId: MODEL_ID, quantity: 4 },
    ]);
    expect(reduced).toEqual([
      {
        assetModelId: MODEL_ID,
        assetModelName: `Model ${MODEL_ID}`,
        requested: 10,
        reserved: 4,
      },
    ]);
  });

  it("writes nothing for a model with no free unit, and reports it as 0", async () => {
    stageTotal(0);

    const reduced = await reserveModelsUpToAvailability({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      requested: [{ assetModelId: MODEL_ID, quantity: 2 }],
    });

    expect(db.bookingModelRequest.upsert).not.toHaveBeenCalled();
    expect(reduced).toEqual([
      expect.objectContaining({ requested: 2, reserved: 0 }),
    ]);
  });

  it("sums a repeated model and ignores entries with nothing to reserve", async () => {
    await reserveModelsUpToAvailability({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      requested: [
        { assetModelId: MODEL_ID, quantity: 2 },
        { assetModelId: MODEL_ID, quantity: 3 },
        { assetModelId: "model-empty", quantity: 0 },
      ],
    });

    expect(writtenQuantities()).toEqual([
      { assetModelId: MODEL_ID, quantity: 5 },
    ]);
  });

  it("splits a plan larger than one batch into separate transactions", async () => {
    const ids = modelIds(MAX_MODELS_PER_RESERVATION_BATCH + 5);

    const reduced = await reserveModelsUpToAvailability({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      // Listed in reverse, so the write order shows the sort.
      requested: [...ids]
        .reverse()
        .map((assetModelId) => ({ assetModelId, quantity: 1 })),
    });

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: RESERVATION_BATCH_TX_TIMEOUT_MS,
    });
    expect(writtenQuantities().map((w) => w.assetModelId)).toEqual(ids);
    expect(reduced).toEqual([]);
  });

  it("keeps the batches that wrote when a later one fails, reporting its models as failed", async () => {
    // why: the failure is logged for Sentry; the test only needs it silent.
    vitest.spyOn(Logger, "error").mockImplementation(() => {});
    const ids = modelIds(MAX_MODELS_PER_RESERVATION_BATCH + 2);
    // why: fail only the second transaction, as a lost connection would.
    const passThrough = vitest.mocked(db.$transaction).getMockImplementation()!;
    vitest
      .mocked(db.$transaction)
      .mockImplementationOnce(passThrough)
      .mockImplementationOnce(() =>
        Promise.reject(new Error("connection lost"))
      );

    const reduced = await reserveModelsUpToAvailability({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      requested: ids.map((assetModelId) => ({ assetModelId, quantity: 1 })),
    });

    expect(writtenQuantities()).toHaveLength(MAX_MODELS_PER_RESERVATION_BATCH);
    expect(reduced).toEqual(
      ids.slice(MAX_MODELS_PER_RESERVATION_BATCH).map((assetModelId) => ({
        assetModelId,
        assetModelName: `Model ${assetModelId}`,
        requested: 1,
        reserved: 0,
        // A failure, not a shortfall, so the message can say so.
        failed: true,
      }))
    );
    expect(Logger.error).toHaveBeenCalledTimes(1);
  });

  it("skips a model outside the workspace", async () => {
    // why: the workspace-scoped name read is what leaves a foreign model out.
    vitest
      .mocked(db.assetModel.findMany)
      .mockResolvedValue([{ id: MODEL_ID, name: "Camera" }] as never);

    const reduced = await reserveModelsUpToAvailability({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
      requested: [
        { assetModelId: MODEL_ID, quantity: 1 },
        { assetModelId: "model-other-org", quantity: 1 },
      ],
    });

    expect(db.assetModel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId: ORG_ID }),
      })
    );
    expect(writtenQuantities()).toEqual([
      { assetModelId: MODEL_ID, quantity: 1 },
    ]);
    expect(reduced).toEqual([]);
  });
});

describe("removeBookingModelRequest", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    installClaimSimulator();
    // why: clearAllMocks only resets call history — `mockResolvedValue`
    // implementations from earlier describe blocks leak into later ones.
    // Re-default the pool reads so each test starts from a clean pool.
    stageTotal(0);
    stageInCustody(0);
    stageReservedConcrete(0);
    stageReservedViaRequest(0);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue(null);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue(null);
    // why: `mockResolvedValue` replaces the implementation for good, and
    // `clearAllMocks` only wipes call history — so the one test that stages a
    // zero-row delete would answer every test after it. Re-default here.
    // @ts-expect-error mocked
    db.bookingModelRequest.deleteMany.mockResolvedValue({ count: 1 });
  });

  it("stops before writing when the booking is someone else's draft under the lock", async () => {
    answerBookingAsOthersDraft();

    await expect(
      removeBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).rejects.toMatchObject({
      status: 403,
      message: "This booking is a draft someone else created.",
    });

    expect(db.bookingModelRequest.deleteMany).not.toHaveBeenCalled();
  });

  it("deletes the row on a DRAFT booking", async () => {
    expect.assertions(2);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      status: BookingStatus.DRAFT,
    });
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      assetModel: { name: "Dell Latitude 5550" },
    });

    await removeBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    expect(db.bookingModelRequest.deleteMany).toHaveBeenCalledWith({
      where: {
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        fulfilledQuantity: 0,
      },
    });
    // The booking's version moves, so a pending request cannot be approved
    // from a page that still showed this reservation.
    expect(db.booking.updateMany).toHaveBeenCalledWith({
      where: { id: BOOKING_ID, organizationId: ORG_ID },
      data: { updatedAt: expect.any(Date) },
    });
  });

  it("locks the reservation row before the assigned-units guard", async () => {
    expect.assertions(2);
    // An ONGOING booking with a reservation nothing has been assigned to:
    // the one state where cancelling is still allowed, and so the only one
    // in which the guard's read can be raced by an arriving unit.
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      status: BookingStatus.ONGOING,
    });
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      fulfilledQuantity: 0,
      assetModel: { name: "Dell Latitude 5550" },
    });

    await removeBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    // The "nothing assigned yet" guard lives in application code, so it is
    // only as good as the read behind it. Unlocked, a scan can fill the
    // reservation between the guard and the delete, and the FK's ON DELETE
    // SET NULL then strips that asset's `bookingModelRequestId` — the exact
    // provenance this guard exists to keep.
    const rowLock = lockOn("BookingModelRequest");
    const readOrder = (
      db.bookingModelRequest.findUnique as unknown as FindUniqueRequestMock
    ).mock.invocationCallOrder[0];

    expect(rowLock).toBeDefined();
    expect(rowLock!.order).toBeLessThan(readOrder);
  });

  it("refuses the cancellation when the delete matches nothing", async () => {
    expect.assertions(1);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      status: BookingStatus.ONGOING,
    });
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      fulfilledQuantity: 0,
      assetModel: { name: "Dell Latitude 5550" },
    });
    // The guard passed, and the write still matched nothing — the only way
    // that happens is a unit arriving in between. Refuse rather than report
    // a cancellation that did not occur.
    // @ts-expect-error mocked
    db.bookingModelRequest.deleteMany.mockResolvedValue({ count: 0 });

    await expect(
      removeBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).rejects.toThrow(ShelfError);
  });

  it("is idempotent when no request exists", async () => {
    expect.assertions(1);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      status: BookingStatus.DRAFT,
    });
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue(null);

    await removeBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    expect(db.bookingModelRequest.deleteMany).not.toHaveBeenCalled();
  });

  it("cancels a reservation nothing was assigned to on an ONGOING booking", async () => {
    expect.assertions(1);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      status: BookingStatus.ONGOING,
    });
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      fulfilledQuantity: 0,
      assetModel: { name: "Dell Latitude 5550" },
    });

    await removeBookingModelRequest({
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      access: ADMIN_ACCESS,
    });

    expect(db.bookingModelRequest.deleteMany).toHaveBeenCalled();
  });

  it("refuses to cancel a reservation that already has units assigned", async () => {
    expect.assertions(2);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      status: BookingStatus.ONGOING,
    });
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      fulfilledQuantity: 2,
      assetModel: { name: "Dell Latitude 5550" },
    });

    // Deleting the row would orphan the two concrete assets it explains.
    // Reducing the quantity to 2 is the way to close it out.
    await expect(
      removeBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).rejects.toThrow(ShelfError);
    expect(db.bookingModelRequest.deleteMany).not.toHaveBeenCalled();
  });

  it.each([
    BookingStatus.COMPLETE,
    BookingStatus.CANCELLED,
    BookingStatus.ARCHIVED,
  ])("rejects cancellation once the booking is %s", async (status) => {
    expect.assertions(2);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING_ID,
      status,
    });

    await expect(
      removeBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      })
    ).rejects.toThrow(ShelfError);
    expect(db.bookingModelRequest.deleteMany).not.toHaveBeenCalled();
  });

  describe("activity events", () => {
    it("records BOOKING_MODEL_REQUEST_REMOVED carrying the cancelled quantity", async () => {
      expect.assertions(1);
      // @ts-expect-error mocked
      db.booking.findUnique.mockResolvedValue({
        id: BOOKING_ID,
        status: BookingStatus.DRAFT,
      });
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue({
        id: "req-1",
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 3,
        fulfilledQuantity: 0,
        assetModel: { name: "Dell Latitude 5550" },
      });

      await removeBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      });

      // The row is gone after this, so the event's `meta` is the only record
      // left of how large the withdrawn commitment was.
      expect(eventsOfAction("BOOKING_MODEL_REQUEST_REMOVED")).toEqual([
        expect.objectContaining({
          entityType: "BOOKING",
          entityId: BOOKING_ID,
          bookingId: BOOKING_ID,
          actorUserId: USER_ID,
          meta: {
            assetModelId: MODEL_ID,
            assetModelName: "Dell Latitude 5550",
            quantity: 3,
          },
        }),
      ]);
    });

    it("states the cancelled unit count in the note", async () => {
      expect.assertions(2);
      // @ts-expect-error mocked
      db.booking.findUnique.mockResolvedValue({
        id: BOOKING_ID,
        status: BookingStatus.DRAFT,
      });
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue({
        id: "req-1",
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 3,
        fulfilledQuantity: 0,
        assetModel: { name: "Dell Latitude 5550" },
      });

      await removeBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      });

      const content = (
        createSystemBookingNote as unknown as {
          mock: { calls: Array<[{ content: string }]> };
        }
      ).mock.calls[0][0].content;

      // Every sibling note in this file names the count; cancellation used to
      // be the outlier, reading "cancelled the model-level reservation for
      // Model" with the operator's 3 units nowhere in the trail.
      expect(content).toContain(
        '**3 ×** {% name text="Dell Latitude 5550" /%} reservation'
      );
      expect(content).toContain("cancelled");
    });

    it("keeps a URL-shaped asset-model name inside a name tag", async () => {
      // @ts-expect-error mocked
      db.booking.findUnique.mockResolvedValue({
        id: BOOKING_ID,
        status: BookingStatus.DRAFT,
      });
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue({
        id: "req-1",
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 3,
        fulfilledQuantity: 0,
        assetModel: {
          name: URL_SHAPED_VALUE,
        },
      });

      await removeBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      });

      const content = (
        createSystemBookingNote as unknown as {
          mock: { calls: Array<[{ content: string }]> };
        }
      ).mock.calls[0][0].content;
      expectValueOnlyInTag(content, URL_SHAPED_VALUE, ["name"]);
    });

    it("cannot be used to inject a live Markdoc tag via the asset-model name", async () => {
      expect.assertions(3);
      // @ts-expect-error mocked
      db.booking.findUnique.mockResolvedValue({
        id: BOOKING_ID,
        status: BookingStatus.DRAFT,
      });
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue({
        id: "req-1",
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 3,
        fulfilledQuantity: 0,
        assetModel: {
          name: 'Dell{% link to="javascript:alert(document.cookie)" text="x" /%}',
        },
      });

      await removeBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      });

      const content = (
        createSystemBookingNote as unknown as {
          mock: { calls: Array<[{ content: string }]> };
        }
      ).mock.calls[0][0].content;

      // Count first — `every` passes vacuously on an empty array, so this
      // is what stops the guard below silently covering nothing if the note
      // ever stopped emitting our own tags. One actor link and the `name` tag
      // carrying the model name.
      const tags = markdocTagsIn(content);
      expect(tags.map((node) => node.tag)).toEqual(["link", "name"]);
      expect(tags[1].attributes.text).not.toContain("{%");
      expect(
        tags.every(
          (node) => !/^javascript:/i.test(String(node.attributes?.to ?? ""))
        )
      ).toBe(true);
    });

    it("records nothing when there is no reservation to cancel", async () => {
      expect.assertions(1);
      // @ts-expect-error mocked
      db.booking.findUnique.mockResolvedValue({
        id: BOOKING_ID,
        status: BookingStatus.DRAFT,
      });
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue(null);

      await removeBookingModelRequest({
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        access: ADMIN_ACCESS,
      });

      // The idempotent no-op path must not report a cancellation.
      expect(recordedEvents()).toEqual([]);
    });
  });
});

describe("materializeModelRequestForAsset", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    installClaimSimulator();
    // why: clearAllMocks only resets call history — `mockResolvedValue`
    // implementations from earlier describe blocks leak into later ones.
    // Re-default the pool reads so each test starts from a clean pool.
    stageTotal(0);
    stageInCustody(0);
    stageReservedConcrete(0);
    stageReservedViaRequest(0);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue(null);
    // @ts-expect-error mocked
    db.booking.findUnique.mockResolvedValue(null);
  });

  // The service takes `tx` as a required arg — we pass the mocked `db`
  // directly because our `$transaction` mock routes callback tx back
  // to `db`, so calling `db.bookingModelRequest.*` is equivalent.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tx = db as any;

  it("increments fulfilledQuantity on a happy-path scan", async () => {
    expect.assertions(3);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      fulfilledQuantity: 0,
      fulfilledAt: null,
      assetModel: { name: "Dell Latitude 5550" },
    });

    const result = await materializeModelRequestForAsset({
      bookingId: BOOKING_ID,
      asset: {
        id: "asset-1",
        title: "Laptop #1",
        assetModelId: MODEL_ID,
        type: AssetType.INDIVIDUAL,
      },
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    // `requestId` is part of the contract, not incidental: the caller stamps
    // it onto the `BookingAsset` row it creates so the booking records WHICH
    // reservation each asset discharged. Dropping it silently would lose that
    // link with no other symptom.
    expect(result).toEqual({
      matched: true,
      requestId: "req-1",
      remaining: 2,
      modelName: "Dell Latitude 5550",
    });
    // The claim is a conditional atomic write. Assert the capacity predicate
    // is IN the statement — a pre-read guard plus an unconditional increment
    // is exactly the shape that over-filled the row under concurrency.
    const sql = (
      (vitest.mocked(db.$queryRaw).mock.calls[0]?.[0] as unknown as string[]) ??
      []
    ).join("?");
    expect(sql).toContain('"fulfilledQuantity" < "quantity"');
    // Row is NEVER deleted under the audit-trail schema.
    expect(db.bookingModelRequest.deleteMany).not.toHaveBeenCalled();
  });

  it("stamps fulfilledAt when the last unit is assigned (never deletes)", async () => {
    expect.assertions(3);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 1,
      fulfilledQuantity: 0,
      fulfilledAt: null,
      assetModel: { name: "Dell Latitude 5550" },
    });

    const result = await materializeModelRequestForAsset({
      bookingId: BOOKING_ID,
      asset: {
        id: "asset-1",
        title: "Laptop #1",
        assetModelId: MODEL_ID,
        type: AssetType.INDIVIDUAL,
      },
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    expect(result).toEqual({
      matched: true,
      requestId: "req-1",
      remaining: 0,
      modelName: "Dell Latitude 5550",
    });
    // Update payload must include BOTH the incremented fulfilledQuantity
    // AND a fulfilledAt timestamp — this is the scan that completes the
    // reservation, so the row becomes historical.
    // The stamp is computed from the POST-write value inside the statement
    // (`CASE WHEN "fulfilledQuantity" + 1 >= "quantity"`), not from the
    // pre-write read — that gap is what let two concurrent claims both decide
    // "not complete" and leave the row delivered-but-unstamped, invisible to
    // the UI and still blocking check-out.
    const sql = (
      (vitest.mocked(db.$queryRaw).mock.calls[0]?.[0] as unknown as string[]) ??
      []
    ).join("?");
    expect(sql).toContain('"fulfilledQuantity" + 1 >= "quantity"');
    // COALESCE keeps an existing stamp rather than moving it on a later write.
    expect(sql).toContain("COALESCE");
  });

  it("returns matched:false when the asset has no model", async () => {
    expect.assertions(2);

    const result = await materializeModelRequestForAsset({
      bookingId: BOOKING_ID,
      asset: {
        id: "asset-1",
        title: "Laptop #1",
        assetModelId: null,
        type: AssetType.INDIVIDUAL,
      },
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    expect(result).toEqual({ matched: false });
    expect(db.bookingModelRequest.findUnique).not.toHaveBeenCalled();
  });

  it("returns matched:false when no request for the asset's model exists", async () => {
    expect.assertions(3);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue(null);

    const result = await materializeModelRequestForAsset({
      bookingId: BOOKING_ID,
      asset: {
        id: "asset-1",
        title: "Laptop #1",
        assetModelId: MODEL_ID,
        type: AssetType.INDIVIDUAL,
      },
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    expect(result).toEqual({ matched: false });
    expect(db.bookingModelRequest.update).not.toHaveBeenCalled();
    expect(db.bookingModelRequest.deleteMany).not.toHaveBeenCalled();
  });

  describe("activity events", () => {
    it("records one BOOKING_MODEL_REQUEST_FULFILLED per unit, joined to the concrete asset", async () => {
      expect.assertions(2);
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue({
        id: "req-1",
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 3,
        fulfilledQuantity: 0,
        fulfilledAt: null,
        assetModel: { name: "Dell Latitude 5550" },
      });

      await materializeModelRequestForAsset({
        bookingId: BOOKING_ID,
        asset: {
          id: "asset-1",
          title: "Laptop #1",
          assetModelId: MODEL_ID,
          type: AssetType.INDIVIDUAL,
        },
        organizationId: ORG_ID,
        userId: USER_ID,
        tx,
      });

      // `assetId` is the join from "3 × Dell were promised" back to the
      // serial numbers that satisfied the promise. One event per UNIT, so
      // the count of events IS the count of units fulfilled.
      expect(eventsOfAction("BOOKING_MODEL_REQUEST_FULFILLED")).toEqual([
        expect.objectContaining({
          entityType: "BOOKING",
          entityId: BOOKING_ID,
          bookingId: BOOKING_ID,
          assetId: "asset-1",
          actorUserId: USER_ID,
          meta: {
            assetModelId: MODEL_ID,
            assetModelName: "Dell Latitude 5550",
            quantity: 3,
            fulfilledQuantity: 1,
            remaining: 2,
          },
        }),
      ]);
      // Two units still outstanding — the request has not closed.
      expect(eventsOfAction("BOOKING_MODEL_REQUEST_CHANGED")).toEqual([]);
    });

    it("records the fulfilledAt change with the same timestamp written to the row", async () => {
      expect.assertions(3);
      // The claim simulator mutates this row the way the statement mutates the
      // real one, so it is also the record of what got written.
      const staged: { fulfilledAt: Date | null } & Record<string, unknown> = {
        id: "req-1",
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 1,
        fulfilledQuantity: 0,
        fulfilledAt: null,
        assetModel: { name: "Dell Latitude 5550" },
      };
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue(staged);

      await materializeModelRequestForAsset({
        bookingId: BOOKING_ID,
        asset: {
          id: "asset-1",
          title: "Laptop #1",
          assetModelId: MODEL_ID,
          type: AssetType.INDIVIDUAL,
        },
        organizationId: ORG_ID,
        userId: USER_ID,
        tx,
      });

      const changes = eventsOfAction("BOOKING_MODEL_REQUEST_CHANGED");
      expect(changes.map((event) => event.field)).toEqual(["fulfilledAt"]);
      // The stamp is computed inside the claim statement and read back from
      // its RETURNING, so the column and the event reporting it cannot
      // disagree — there is only one value.
      // Asserted non-null first: `?.` alone would let a never-stamped row and
      // a never-emitted value match each other as undefined.
      const writtenAt = staged.fulfilledAt;
      expect(writtenAt).toBeInstanceOf(Date);
      expect(changes[0].toValue).toBe(writtenAt?.toISOString());
    });

    it("records no event when the scan matches no outstanding request", async () => {
      expect.assertions(1);
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue({
        id: "req-1",
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 2,
        fulfilledQuantity: 2,
        fulfilledAt: new Date("2026-05-02T10:00:00Z"),
        assetModel: { name: "Dell Latitude 5550" },
      });

      await materializeModelRequestForAsset({
        bookingId: BOOKING_ID,
        asset: {
          id: "asset-1",
          title: "Laptop #1",
          assetModelId: MODEL_ID,
          type: AssetType.INDIVIDUAL,
        },
        organizationId: ORG_ID,
        userId: USER_ID,
        tx,
      });

      // Over-count scans fall through to the caller's direct-booking path,
      // which emits its own BOOKING_ASSETS_ADDED. Recording a fulfilment
      // here would double-count the unit.
      expect(recordedEvents()).toEqual([]);
    });

    it("supplies the actor snapshot rather than re-reading the user per scanned asset", async () => {
      expect.assertions(2);
      // @ts-expect-error mocked
      db.bookingModelRequest.findUnique.mockResolvedValue({
        id: "req-1",
        bookingId: BOOKING_ID,
        assetModelId: MODEL_ID,
        quantity: 3,
        fulfilledQuantity: 0,
        fulfilledAt: null,
        assetModel: { name: "Dell Latitude 5550" },
      });

      await materializeModelRequestForAsset({
        bookingId: BOOKING_ID,
        asset: {
          id: "asset-1",
          title: "Laptop #1",
          assetModelId: MODEL_ID,
          type: AssetType.INDIVIDUAL,
        },
        organizationId: ORG_ID,
        userId: USER_ID,
        tx,
      });

      expect(db.activityEvent.create).toHaveBeenCalled();
      // This runs once per scanned asset inside the caller's transaction —
      // an extra user read here is a per-asset round-trip against the
      // interactive-tx budget (the P2028 class).
      expect(db.user.findUnique).not.toHaveBeenCalled();
    });
  });

  it("keeps a URL-shaped asset-model name and asset title inside tags", async () => {
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      fulfilledQuantity: 0,
      fulfilledAt: null,
      assetModel: {
        name: URL_SHAPED_VALUE,
      },
    });

    await materializeModelRequestForAsset({
      bookingId: BOOKING_ID,
      asset: {
        id: "asset-1",
        title: URL_SHAPED_VALUE,
        assetModelId: MODEL_ID,
        type: AssetType.INDIVIDUAL,
      },
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    const content = (
      db.bookingNote.create as unknown as {
        mock: { calls: Array<[{ data: { content: string } }]> };
      }
    ).mock.calls[0][0].data.content;
    expectValueOnlyInTag(content, URL_SHAPED_VALUE, ["name", "link"]);
    expect(content).toContain(
      `{% link to="/assets/asset-1" text="${URL_SHAPED_VALUE}" /%}`
    );
  });

  it("cannot be used to inject a live Markdoc tag via the asset-model name or asset title", async () => {
    expect.assertions(3);
    // Both values are free-form user input spliced into the scan note.
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      fulfilledQuantity: 0,
      fulfilledAt: null,
      assetModel: {
        name: 'Dell{% link to="javascript:alert(document.cookie)" text="x" /%}',
      },
    });

    await materializeModelRequestForAsset({
      bookingId: BOOKING_ID,
      asset: {
        id: "asset-1",
        title: '" /%}{% link to="javascript:alert(1)" text="pwned',
        assetModelId: MODEL_ID,
        type: AssetType.INDIVIDUAL,
      },
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    const content = (
      db.bookingNote.create as unknown as {
        mock: { calls: Array<[{ data: { content: string } }]> };
      }
    ).mock.calls[0][0].data.content;

    // Count first — `every` passes vacuously on an empty array, so this is
    // what stops both guards below silently covering nothing if the note
    // ever stopped emitting our own tags. This note carries four: the actor
    // link, the scanned asset's link and the model name's two `name` tags.
    const tags = markdocTagsIn(content);
    expect(tags).toHaveLength(4);
    // Only the links and `name` tags we emit ourselves...
    expect(
      tags.every((node) => node.tag === "link" || node.tag === "name")
    ).toBe(true);
    // ...and none of them points anywhere the attacker chose.
    expect(
      tags.every(
        (node) => !/^javascript:/i.test(String(node.attributes?.to ?? ""))
      )
    ).toBe(true);
  });
});

describe("getBookingModelTabData", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    installClaimSimulator();
    // why: clearAllMocks only resets call history — `mockResolvedValue`
    // implementations from earlier describe blocks leak into later ones.
    // Re-default the pool reads so each test starts from a clean pool.
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(0);
    // @ts-expect-error mocked
    db.assetModel.findMany.mockResolvedValue([]);
    stageTotal(0);
    stageInCustody(0);
    stageReservedConcrete(0);
    stageReservedViaRequest(0);
  });

  /** Minimal `BookingForModelTab` fixture with no model requests. */
  const emptyBooking = {
    id: BOOKING_ID,
    from,
    to,
    modelRequests: [],
  };

  it("hides the Models tab and returns empty lists when the org has no models", async () => {
    expect.assertions(4);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(0);

    const result = await getBookingModelTabData({
      organizationId: ORG_ID,
      booking: emptyBooking,
      viewer: { seesAllBookings: true },
    });

    expect(result.showModelsTab).toBe(false);
    expect(result.assetModels).toEqual([]);
    expect(result.totalAssetModels).toBe(0);
    // `booking.modelRequests` is still projected even with no models —
    // the two are independent (a model could be deleted after a request
    // was made against it).
    expect(result.modelRequests).toEqual([]);
    // `findMany` must be skipped entirely when the count is 0 — no point
    // querying a picker list nobody will see.
  });

  it("does not query the model list when the org has no models", async () => {
    expect.assertions(1);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(0);

    await getBookingModelTabData({
      organizationId: ORG_ID,
      booking: emptyBooking,
      viewer: { seesAllBookings: true },
    });

    expect(db.assetModel.findMany).not.toHaveBeenCalled();
  });

  it("carries image, default category and per-model availability into assetModels", async () => {
    expect.assertions(5);
    const category = { id: "cat-1", name: "Laptops", color: "#123456" };
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(2);
    // @ts-expect-error mocked
    db.assetModel.findMany.mockResolvedValue([
      {
        id: "model-1",
        name: "Dell Latitude 5550",
        image: "https://cdn.example/dell.jpg",
        thumbnailImage: "https://cdn.example/dell-thumb.jpg",
        defaultCategory: category,
      },
      {
        id: "model-2",
        name: "MacBook Pro 16",
        image: null,
        thumbnailImage: null,
        defaultCategory: null,
      },
    ]);
    stageTotal(10);
    stageInCustody(1);
    stageReservedConcrete(2);
    stageReservedViaRequest(3);

    const result = await getBookingModelTabData({
      organizationId: ORG_ID,
      booking: emptyBooking,
      viewer: { seesAllBookings: true },
    });

    expect(result.showModelsTab).toBe(true);
    // 10 total - 1 custody - 2 concrete - 3 via request = 4 available
    expect(result.assetModels).toEqual([
      {
        id: "model-1",
        name: "Dell Latitude 5550",
        image: "https://cdn.example/dell.jpg",
        thumbnailImage: "https://cdn.example/dell-thumb.jpg",
        defaultCategory: category,
        namedNotInCustody: 0,
        total: 10,
        available: 4,
        reservedConcrete: 2,
        reservedViaRequest: 3,
        inCustody: 1,
        notReturned: { count: 0, bookings: [] },
      },
      {
        id: "model-2",
        name: "MacBook Pro 16",
        image: null,
        thumbnailImage: null,
        defaultCategory: null,
        namedNotInCustody: 0,
        total: 10,
        available: 4,
        reservedConcrete: 2,
        reservedViaRequest: 3,
        inCustody: 1,
        notReturned: { count: 0, bookings: [] },
      },
    ]);
    // The Models tab renders the image and category from this select.
    const findManyCall = (
      db.assetModel.findMany as ReturnType<typeof vitest.fn>
    ).mock.calls[0]?.[0];
    expect(findManyCall?.select).toEqual({
      id: true,
      name: true,
      image: true,
      thumbnailImage: true,
      defaultCategory: { select: { id: true, name: true, color: true } },
    });
    expect(result.totalAssetModels).toBe(2);
    expect(result).toMatchObject({ modelsPage: 1, modelsPerPage: 50 });
  });

  it("reads the requested page of models and reports it back", async () => {
    expect.assertions(3);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(120);

    const result = await getBookingModelTabData({
      organizationId: ORG_ID,
      booking: emptyBooking,
      viewer: { seesAllBookings: true },
      page: 3,
    });

    const findManyCall = (
      db.assetModel.findMany as ReturnType<typeof vitest.fn>
    ).mock.calls[0]?.[0];
    expect(findManyCall?.skip).toBe(100);
    expect(findManyCall?.take).toBe(50);
    expect(result).toMatchObject({ modelsPage: 3, modelsPerPage: 50 });
  });

  it("lists every model by default, without an asset filter", async () => {
    expect.assertions(2);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(3);

    const result = await getBookingModelTabData({
      organizationId: ORG_ID,
      booking: emptyBooking,
      viewer: { seesAllBookings: true },
    });

    const findManyCall = (
      db.assetModel.findMany as ReturnType<typeof vitest.fn>
    ).mock.calls[0]?.[0];
    expect(findManyCall?.where).toEqual({ organizationId: ORG_ID });
    // No filter and no search: the full-org count is reused, not re-queried.
    expect(result.matchedAssetModels).toBe(3);
  });

  it("hides models without assets, keeping ones this booking reserves", async () => {
    expect.assertions(3);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValueOnce(17).mockResolvedValueOnce(4);

    const result = await getBookingModelTabData({
      organizationId: ORG_ID,
      viewer: { seesAllBookings: true },
      booking: {
        ...emptyBooking,
        modelRequests: [
          {
            assetModelId: "model-reserved",
            quantity: 1,
            fulfilledQuantity: 0,
            fulfilledAt: null,
            assetModel: { name: "Reserved model" },
          },
        ],
      },
      showModelsWithoutAssets: false,
    });

    const expectedWhere = {
      organizationId: ORG_ID,
      OR: [
        {
          assets: {
            some: {
              type: "INDIVIDUAL",
              archivedAt: null,
              outOfServiceAt: null,
            },
          },
        },
        { id: { in: ["model-reserved"] } },
      ],
    };
    // Without pinning the list is one read under the filter.
    const findManyCalls = (
      db.assetModel.findMany as ReturnType<typeof vitest.fn>
    ).mock.calls.map((call) => call[0]?.where);
    expect(findManyCalls).toEqual([expectedWhere]);
    // The page count follows the filtered list, not the full-org count.
    expect(db.assetModel.count).toHaveBeenLastCalledWith({
      where: expectedWhere,
    });
    expect(result.matchedAssetModels).toBe(4);
  });

  /** One `AssetModel` row in the shape the tab selects. */
  const modelRow = (id: string) => ({
    id,
    name: id,
    image: null,
    thumbnailImage: null,
    defaultCategory: null,
  });

  /** A booking reserving the given models, one unit each. */
  const bookingReserving = (...assetModelIds: string[]) => ({
    ...emptyBooking,
    modelRequests: assetModelIds.map((assetModelId) => ({
      assetModelId,
      quantity: 1,
      fulfilledQuantity: 0,
      fulfilledAt: null,
      assetModel: { name: assetModelId },
    })),
  });

  it("leads with the models this booking reserves", async () => {
    expect.assertions(3);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(5);
    (db.assetModel.findMany as unknown as Mock)
      .mockResolvedValueOnce([modelRow("zebra-camera")])
      .mockResolvedValueOnce([modelRow("alpha"), modelRow("beta")]);

    const result = await getBookingModelTabData({
      organizationId: ORG_ID,
      viewer: { seesAllBookings: true },
      booking: bookingReserving("zebra-camera"),
      pinReservedModels: true,
    });

    expect(result.assetModels.map((m) => m.id)).toEqual([
      "zebra-camera",
      "alpha",
      "beta",
    ]);
    // The rest fill what the reserved model leaves of the first page.
    const restCall = (db.assetModel.findMany as ReturnType<typeof vitest.fn>)
      .mock.calls[1]?.[0];
    expect(restCall?.skip).toBe(0);
    expect(restCall?.take).toBe(49);
  });

  it("offsets later pages by the reserved models already shown", async () => {
    expect.assertions(2);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(120);
    // @ts-expect-error mocked
    db.assetModel.findMany.mockResolvedValueOnce([modelRow("zebra-camera")]);

    await getBookingModelTabData({
      organizationId: ORG_ID,
      viewer: { seesAllBookings: true },
      booking: bookingReserving("zebra-camera"),
      page: 2,
      pinReservedModels: true,
    });

    // Page 1 showed the reserved model and 49 others, so page 2 starts at the
    // 50th of the others.
    const restCall = (db.assetModel.findMany as ReturnType<typeof vitest.fn>)
      .mock.calls[1]?.[0];
    expect(restCall?.skip).toBe(49);
    expect(restCall?.take).toBe(50);
  });

  it("orders purely by name unless pinning is asked for", async () => {
    expect.assertions(2);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(5);

    await getBookingModelTabData({
      organizationId: ORG_ID,
      viewer: { seesAllBookings: true },
      booking: bookingReserving("zebra-camera"),
    });

    // One read, not split around the reservation: a client appending pages
    // (the mobile picker) needs an order reservations cannot shift.
    const calls = (db.assetModel.findMany as ReturnType<typeof vitest.fn>).mock
      .calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]?.where).toEqual({ organizationId: ORG_ID });
  });

  it("fills a page with reserved models alone when they cover it", async () => {
    expect.assertions(2);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(80);
    const reservedIds = Array.from({ length: 60 }, (_, i) => `r${i}`);
    (db.assetModel.findMany as unknown as Mock).mockResolvedValueOnce(
      reservedIds.map(modelRow)
    );

    const result = await getBookingModelTabData({
      organizationId: ORG_ID,
      viewer: { seesAllBookings: true },
      booking: bookingReserving(...reservedIds),
      pinReservedModels: true,
    });

    expect(result.assetModels.map((m) => m.id)).toEqual(
      reservedIds.slice(0, 50)
    );
    // No room left, so the rest are not read at all.
    expect(db.assetModel.findMany).toHaveBeenCalledTimes(1);
  });

  it("pages through the reserved block before the rest", async () => {
    expect.assertions(3);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(80);
    const reservedIds = Array.from({ length: 60 }, (_, i) => `r${i}`);
    (db.assetModel.findMany as unknown as Mock)
      .mockResolvedValueOnce(reservedIds.map(modelRow))
      .mockResolvedValueOnce([modelRow("alpha")]);

    const result = await getBookingModelTabData({
      organizationId: ORG_ID,
      viewer: { seesAllBookings: true },
      booking: bookingReserving(...reservedIds),
      page: 2,
      pinReservedModels: true,
    });

    // Page 2 shows the last 10 reserved models, then 40 of the rest from
    // the first of them.
    expect(result.assetModels.slice(0, 10).map((m) => m.id)).toEqual(
      reservedIds.slice(50)
    );
    const restCall = (db.assetModel.findMany as ReturnType<typeof vitest.fn>)
      .mock.calls[1]?.[0];
    expect(restCall?.skip).toBe(0);
    expect(restCall?.take).toBe(40);
  });

  it("narrows the pinned models by the search too", async () => {
    expect.assertions(1);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(5);

    await getBookingModelTabData({
      organizationId: ORG_ID,
      viewer: { seesAllBookings: true },
      booking: bookingReserving("zebra-camera"),
      search: "dell",
      pinReservedModels: true,
    });

    const reservedCall = (
      db.assetModel.findMany as ReturnType<typeof vitest.fn>
    ).mock.calls[0]?.[0];
    expect(reservedCall?.where).toEqual({
      AND: [
        {
          organizationId: ORG_ID,
          name: { contains: "dell", mode: "insensitive" },
        },
        { id: { in: ["zebra-camera"] } },
      ],
    });
  });

  it("clamps a page past the end only when asked to", async () => {
    expect.assertions(4);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(3);

    const clamped = await getBookingModelTabData({
      organizationId: ORG_ID,
      booking: emptyBooking,
      viewer: { seesAllBookings: true },
      page: 5,
      clampPageToResults: true,
    });
    const clampedCall = (db.assetModel.findMany as ReturnType<typeof vitest.fn>)
      .mock.calls[0]?.[0];
    expect(clamped.modelsPage).toBe(1);
    expect(clampedCall?.skip).toBe(0);

    // A client that stops on an empty page keeps the page it asked for.
    const unclamped = await getBookingModelTabData({
      organizationId: ORG_ID,
      booking: emptyBooking,
      viewer: { seesAllBookings: true },
      page: 5,
    });
    const unclampedCall = (
      db.assetModel.findMany as ReturnType<typeof vitest.fn>
    ).mock.calls[1]?.[0];
    expect(unclamped.modelsPage).toBe(5);
    expect(unclampedCall?.skip).toBe(200);
  });

  it("reports the units the booking holds by name outside custody", async () => {
    expect.assertions(1);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(1);
    // @ts-expect-error mocked
    db.assetModel.findMany.mockResolvedValue([modelRow("model-1")]);
    // why: `readOwnNamedUnits` reads this booking's units of the page's models;
    // one is free, one is with a custodian and already off the pool.
    (db.asset.findMany as unknown as Mock).mockResolvedValueOnce([
      { id: "unit-1", assetModelId: "model-1", custody: [] },
      { id: "unit-2", assetModelId: "model-1", custody: [{ id: "c-1" }] },
    ]);

    const result = await getBookingModelTabData({
      organizationId: ORG_ID,
      booking: emptyBooking,
      viewer: { seesAllBookings: true },
    });

    expect(result.assetModels[0]?.namedNotInCustody).toBe(1);
  });

  it("projects modelRequests: assetModelName, ISO date, and null pass-through", async () => {
    expect.assertions(1);

    const fulfilledAt = new Date("2026-05-02T10:00:00Z");
    const booking = {
      id: BOOKING_ID,
      from,
      to,
      modelRequests: [
        {
          assetModelId: "model-1",
          quantity: 3,
          fulfilledQuantity: 3,
          fulfilledAt,
          assetModel: { name: "Dell Latitude 5550" },
        },
        {
          assetModelId: "model-2",
          quantity: 2,
          fulfilledQuantity: 0,
          fulfilledAt: null,
          assetModel: { name: "MacBook Pro 16" },
        },
      ],
    };

    const result = await getBookingModelTabData({
      organizationId: ORG_ID,
      booking,
      viewer: { seesAllBookings: true },
    });

    expect(result.modelRequests).toEqual([
      {
        assetModelId: "model-1",
        assetModelName: "Dell Latitude 5550",
        quantity: 3,
        fulfilledQuantity: 3,
        fulfilledAt: fulfilledAt.toISOString(),
      },
      {
        assetModelId: "model-2",
        assetModelName: "MacBook Pro 16",
        quantity: 2,
        fulfilledQuantity: 0,
        fulfilledAt: null,
      },
    ]);
  });

  describe("units still out on a booking whose end has passed", () => {
    /** One model whose only other booking ended in the past with a unit out. */
    function stageOneLateUnit() {
      // @ts-expect-error mocked
      db.assetModel.count.mockResolvedValue(1);
      // @ts-expect-error mocked
      db.assetModel.findMany.mockResolvedValue([
        { id: MODEL_ID, name: "Dell Latitude 5550" },
      ]);
      stageTotal(3);
      // The window (`from` to `to`) starts after this booking ended, and its
      // end is in the past for the real clock too.
      stageOtherBookings([
        {
          id: "late",
          name: "Late shoot",
          from: new Date("2026-04-01T09:00:00Z"),
          to: new Date("2026-04-02T09:00:00Z"),
          bookingAssets: [
            {
              assetId: "unit-1",
              checkedOutAt: new Date("2026-04-01T09:00:00Z"),
              checkedInAt: null,
              asset: { assetModelId: MODEL_ID },
            },
          ],
        },
      ]);
    }

    it("names the late booking for a member who sees every booking", async () => {
      expect.assertions(2);
      stageOneLateUnit();

      const result = await getBookingModelTabData({
        organizationId: ORG_ID,
        booking: emptyBooking,
        viewer: { seesAllBookings: true },
      });

      expect(result.assetModels[0].available).toBe(3);
      expect(result.assetModels[0].notReturned).toEqual({
        count: 1,
        bookings: [{ id: "late", name: "Late shoot", units: 1 }],
      });
    });

    it("sends the count alone to a member who sees only their own bookings", async () => {
      expect.assertions(1);
      stageOneLateUnit();

      const result = await getBookingModelTabData({
        organizationId: ORG_ID,
        booking: emptyBooking,
        viewer: { seesAllBookings: false },
      });

      expect(result.assetModels[0].notReturned).toEqual({
        count: 1,
        bookings: [],
      });
    });
  });

  it("scopes the model count + list to the caller's organizationId", async () => {
    expect.assertions(2);
    // @ts-expect-error mocked
    db.assetModel.count.mockResolvedValue(1);
    // @ts-expect-error mocked
    db.assetModel.findMany.mockResolvedValue([
      { id: "model-1", name: "Dell Latitude 5550" },
    ]);

    await getBookingModelTabData({
      organizationId: ORG_ID,
      booking: emptyBooking,
      viewer: { seesAllBookings: true },
    });

    // A model belonging to another org must never leak into this org's
    // picker — both the count and the list query must be scoped.
    expect(db.assetModel.count).toHaveBeenCalledWith({
      where: { organizationId: ORG_ID },
    });
    const findManyCall = (
      db.assetModel.findMany as ReturnType<typeof vitest.fn>
    ).mock.calls[0]?.[0];
    expect(findManyCall?.where).toEqual({ organizationId: ORG_ID });
  });
});

/**
 * `fulfilModelRequestsForAssets` is the chokepoint every add-assets surface
 * routes through — web "Manage assets", the web scanner, the asset index and
 * the mobile API. Its guarantees are what make those surfaces agree, so they
 * are pinned here rather than left to whichever caller happens to be tested.
 */
describe("claimUnstampedBookingRows", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tx = db as any;

  /** One eligible row, in the shape the claim selects. */
  const row = (id: string, assetModelId: string | null = MODEL_ID) => ({
    asset: {
      id,
      title: `Asset ${id}`,
      assetModelId,
      type: AssetType.INDIVIDUAL,
    },
  });

  /**
   * `bookingAsset.findMany` serves two reads here: this function's eligible-row
   * lookup (`bookingModelRequestId: null`) and the helper's stamp guard
   * (`{ not: null }`). Route on the `where` rather than on call order, which
   * breaks silently the moment a read is added between them.
   */
  function stageRows(
    eligible: ReturnType<typeof row>[],
    stampedAssetIds: string[] = []
  ) {
    // @ts-expect-error mocked
    db.bookingAsset.findMany.mockImplementation(
      (args: { where?: { bookingModelRequestId?: unknown } }) =>
        args?.where?.bookingModelRequestId === null
          ? eligible
          : stampedAssetIds.map((assetId) => ({ assetId }))
    );
  }

  /**
   * An outstanding reservation for `MODEL_ID`, and nothing for any other model.
   *
   * The lookup is keyed on `bookingId_assetModelId`, so a blanket resolve would
   * answer for every model and hide the case where an asset's model reserves
   * nothing here. The claim simulator calls this same stub with no arguments to
   * read the current row, which is why a missing `where` still resolves.
   */
  function stageRequest(quantity = 5, fulfilledQuantity = 0) {
    const request = {
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity,
      fulfilledQuantity,
      fulfilledAt: null,
      assetModel: { name: "Dell Latitude 5550" },
    };
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockImplementation(
      (args?: {
        where?: { bookingId_assetModelId?: { assetModelId?: string } };
      }) => {
        const asked = args?.where?.bookingId_assetModelId?.assetModelId;
        return asked === undefined || asked === MODEL_ID ? request : null;
      }
    );
  }

  beforeEach(() => {
    vitest.clearAllMocks();
    installClaimSimulator();
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue(null);
    stageRows([]);
  });

  it("locks the eligible rows before discharging anything", async () => {
    expect.assertions(4);
    stageRows([row("asset-1")]);
    stageRequest();

    await claimUnstampedBookingRows(
      {
        bookingId: BOOKING_ID,
        assetIds: ["asset-1"],
        organizationId: ORG_ID,
        userId: USER_ID,
      },
      tx
    );

    // Two scanners can reach the same unstamped row at once. This path stamps
    // and decrements in separate statements, so without the lock both pass the
    // eligibility read, both discharge a unit, and only one stamp lands.
    const lock = lockOn("BookingAsset");
    expect(lock).toBeDefined();
    // The predicate has to be the eligibility one, or the lock guards the
    // wrong rows: a lock on every row of the booking serialises unrelated
    // scans, and one missing `bookingModelRequestId IS NULL` re-locks rows
    // that already answered.
    expect(lock?.sql).toContain('ba."bookingModelRequestId" IS NULL');
    expect(lock?.sql).toContain('ba."assetKitId" IS NULL');
    // Taken before the decrement, not after it. Locking once the unit is
    // already discharged protects nothing.
    const decrement = rawStatements().find((statement) =>
      statement.sql.includes('SET "fulfilledQuantity"')
    );
    expect(lock?.order).toBeLessThan(decrement?.order ?? Infinity);
  });

  it("discharges nothing when the lock finds the row already claimed", async () => {
    expect.assertions(2);
    // The losing side of that race: the winner committed its stamp while this
    // transaction waited on the row, so the predicate no longer matches.
    stageRows([]);
    stageRequest();

    const claimed = await claimUnstampedBookingRows(
      {
        bookingId: BOOKING_ID,
        assetIds: ["asset-1"],
        organizationId: ORG_ID,
        userId: USER_ID,
      },
      tx
    );

    expect(claimed.size).toBe(0);
    // The early return has to sit ABOVE the decrement. A reservation that lost
    // the race must be left exactly as the winner set it.
    expect(
      (
        await (
          db.bookingModelRequest.findUnique as unknown as FindUniqueRequestMock
        )()
      )?.fulfilledQuantity
    ).toBe(0);
  });

  it("claims for a standalone row that carries no stamp, and writes it", async () => {
    // The state a unit lands in when it was added before the reservation
    // existed. It is on the booking answering nothing until this runs.
    stageRows([row("asset-1")]);
    stageRequest();

    const result = await claimUnstampedBookingRows(
      {
        bookingId: BOOKING_ID,
        assetIds: ["asset-1"],
        organizationId: ORG_ID,
        userId: USER_ID,
      },
      tx
    );

    expect(result).toEqual(new Map([["asset-1", "req-1"]]));
    // Every other caller stamps while inserting; this is the only path that
    // writes the column onto a row that already exists.
    expect(db.bookingAsset.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          bookingId: BOOKING_ID,
          assetId: "asset-1",
          assetKitId: null,
          bookingModelRequestId: null,
        }),
        data: { bookingModelRequestId: "req-1" },
      })
    );
  });

  it("reads only standalone, unstamped rows of this booking and org", async () => {
    stageRows([row("asset-1")]);
    stageRequest();

    await claimUnstampedBookingRows(
      {
        bookingId: BOOKING_ID,
        assetIds: ["asset-1"],
        organizationId: ORG_ID,
        userId: USER_ID,
      },
      tx
    );

    // A kit-driven row is answered by scanning its kit, and `assetIds` is
    // request input, so the read is org-scoped through the booking.
    expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          bookingId: BOOKING_ID,
          assetKitId: null,
          bookingModelRequestId: null,
          booking: { organizationId: ORG_ID },
        }),
      })
    );
  });

  it("writes nothing when the asset already answered on this booking", async () => {
    // The row this function reads is unstamped, but the asset holds a stamped
    // row elsewhere on the booking, so it has already discharged a unit.
    stageRows([row("asset-1")], ["asset-1"]);
    stageRequest();

    const result = await claimUnstampedBookingRows(
      {
        bookingId: BOOKING_ID,
        assetIds: ["asset-1"],
        organizationId: ORG_ID,
        userId: USER_ID,
      },
      tx
    );

    expect(result).toEqual(new Map());
    expect(db.bookingAsset.updateMany).not.toHaveBeenCalled();
  });

  it("writes nothing when the asset's model answers no reservation here", async () => {
    stageRows([row("asset-1", "some-other-model")]);
    stageRequest();

    const result = await claimUnstampedBookingRows(
      {
        bookingId: BOOKING_ID,
        assetIds: ["asset-1"],
        organizationId: ORG_ID,
        userId: USER_ID,
      },
      tx
    );

    expect(result).toEqual(new Map());
    expect(db.bookingAsset.updateMany).not.toHaveBeenCalled();
  });

  it("stops at the reserved quantity", async () => {
    stageRows([row("asset-1"), row("asset-2"), row("asset-3")]);
    stageRequest(2);

    const result = await claimUnstampedBookingRows(
      {
        bookingId: BOOKING_ID,
        assetIds: ["asset-1", "asset-2", "asset-3"],
        organizationId: ORG_ID,
        userId: USER_ID,
      },
      tx
    );

    // Two reserved units, three units present: the third stays a plain row.
    expect(result.size).toBe(2);
    expect(db.bookingAsset.updateMany).toHaveBeenCalledTimes(2);
  });

  it("touches nothing when no eligible row comes back", async () => {
    stageRows([]);
    stageRequest();

    const result = await claimUnstampedBookingRows(
      {
        bookingId: BOOKING_ID,
        assetIds: ["asset-1"],
        organizationId: ORG_ID,
        userId: USER_ID,
      },
      tx
    );

    expect(result).toEqual(new Map());
    expect(db.bookingModelRequest.count).not.toHaveBeenCalled();
    expect(db.bookingAsset.updateMany).not.toHaveBeenCalled();
  });

  it("does not read anything for an empty scan", async () => {
    const result = await claimUnstampedBookingRows(
      {
        bookingId: BOOKING_ID,
        assetIds: [],
        organizationId: ORG_ID,
        userId: USER_ID,
      },
      tx
    );

    expect(result).toEqual(new Map());
    expect(db.bookingAsset.findMany).not.toHaveBeenCalled();
  });
});

describe("fulfilModelRequestsForAssets", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tx = db as any;

  const asset = (id: string, assetModelId: string | null = MODEL_ID) => ({
    id,
    title: `Asset ${id}`,
    assetModelId,
    type: AssetType.INDIVIDUAL,
  });

  beforeEach(() => {
    vitest.clearAllMocks();
    installClaimSimulator();
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue(null);
  });

  it("returns the reservation each asset discharged, keyed by asset", async () => {
    expect.assertions(1);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 5,
      fulfilledQuantity: 0,
      fulfilledAt: null,
      assetModel: { name: "Dell Latitude 5550" },
    });

    const result = await fulfilModelRequestsForAssets({
      bookingId: BOOKING_ID,
      assets: [asset("asset-1")],
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    // The map IS the provenance the caller persists. An empty map here means
    // `BookingAsset.bookingModelRequestId` never gets stamped.
    expect(result).toEqual(new Map([["asset-1", "req-1"]]));
  });

  it("refuses a second claim from an asset that already answered on this booking", async () => {
    expect.assertions(2);
    // why: the asset holds a row carrying a stamp, which is the record that it
    // has already discharged a unit here — however it arrived, loose or in a
    // kit.
    // @ts-expect-error mocked
    db.bookingAsset.findMany.mockResolvedValue([{ assetId: "asset-1" }]);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 5,
      fulfilledQuantity: 1,
      fulfilledAt: null,
      assetModel: { name: "Dell Latitude 5550" },
    });

    const result = await fulfilModelRequestsForAssets({
      bookingId: BOOKING_ID,
      assets: [asset("asset-1")],
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    // One physical unit, one reserved unit. Claiming again would report a
    // 2-unit reservation as satisfied with one camera behind it.
    expect(result).toEqual(new Map());
    expect(db.bookingModelRequest.findUnique).not.toHaveBeenCalled();
  });

  it("still claims for an asset already on the booking whose row carries no stamp", async () => {
    expect.assertions(1);
    // why: the read is scoped to stamped rows, so an unstamped row simply does
    // not come back — the asset is present but has discharged nothing.
    // @ts-expect-error mocked
    db.bookingAsset.findMany.mockResolvedValue([]);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 5,
      fulfilledQuantity: 0,
      fulfilledAt: null,
      assetModel: { name: "Dell Latitude 5550" },
    });

    const result = await fulfilModelRequestsForAssets({
      bookingId: BOOKING_ID,
      assets: [asset("asset-1")],
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    expect(result).toEqual(new Map([["asset-1", "req-1"]]));
  });

  it("reads the already-claimed assets once for the whole call", async () => {
    expect.assertions(2);

    await fulfilModelRequestsForAssets({
      bookingId: BOOKING_ID,
      assets: [asset("asset-1"), asset("asset-2"), asset("asset-3")],
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    // One indexed read, not one per asset: this runs inside the caller's
    // interactive transaction, where a bulk add can carry hundreds of assets.
    expect(db.bookingAsset.findMany).toHaveBeenCalledTimes(1);
    expect(db.bookingAsset.findMany).toHaveBeenCalledWith({
      where: {
        bookingId: BOOKING_ID,
        assetId: { in: ["asset-1", "asset-2", "asset-3"] },
        bookingModelRequestId: { not: null },
      },
      select: { assetId: true },
    });
  });

  it("omits assets that matched no outstanding reservation", async () => {
    expect.assertions(1);
    // findUnique default is null — no request exists for this model.
    const result = await fulfilModelRequestsForAssets({
      bookingId: BOOKING_ID,
      assets: [asset("asset-1"), asset("asset-2", null)],
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    // Not an error: adding assets to a booking with no reservations is the
    // overwhelmingly common case.
    expect(result).toEqual(new Map());
  });

  it("decrements once per asset when several units of one model arrive together", async () => {
    expect.assertions(3);
    // A single 3-unit reservation, read fresh before each write. The service
    // must see the previous increment, so the mock advances the counter the
    // way the database would.
    // ONE mutable row, so the claim simulator's increment is visible to the
    // loop's next read — exactly how a committed row behaves.
    const row = {
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 3,
      fulfilledQuantity: 0,
      fulfilledAt: null as Date | null,
      assetModel: { name: "Dell Latitude 5550" },
    };
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockImplementation(() =>
      Promise.resolve(row)
    );

    const result = await fulfilModelRequestsForAssets({
      bookingId: BOOKING_ID,
      assets: [asset("a1"), asset("a2"), asset("a3")],
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    // Three physical units delivered against a 3-unit promise must drain it
    // exactly. Running these concurrently would let two reads observe the
    // same `fulfilledQuantity` and lose an increment — which is why the
    // helper loops sequentially.
    expect(row.fulfilledQuantity).toBe(3);
    expect(result.size).toBe(3);
    // The last claim completes the reservation, and its `fulfilledAt` change
    // travels in the same batched event write as the per-unit events.
    const events = vitest
      .mocked(db.activityEvent.createMany)
      .mock.calls.flatMap((call) => call[0]?.data ?? []) as Array<{
      action: string;
      field?: string | null;
    }>;
    expect(events).toContainEqual(
      expect.objectContaining({
        action: "BOOKING_MODEL_REQUEST_CHANGED",
        field: "fulfilledAt",
      })
    );
  });

  it("stops decrementing once the reservation is full, so extras are plain assets", async () => {
    expect.assertions(2);
    const row = {
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 1,
      fulfilledQuantity: 0,
      fulfilledAt: null as Date | null,
      assetModel: { name: "Dell Latitude 5550" },
    };
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockImplementation(() =>
      Promise.resolve(row)
    );

    const result = await fulfilModelRequestsForAssets({
      bookingId: BOOKING_ID,
      assets: [asset("a1"), asset("a2"), asset("a3")],
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    // Over-delivery is legitimate — the operator may want more than they
    // reserved. The extras join the booking as ordinary assets; only the
    // first discharges the promise, so only it carries provenance.
    expect(row.fulfilledQuantity).toBe(1);
    expect(result).toEqual(new Map([["a1", "req-1"]]));
  });

  // This loop runs inside the caller's interactive transaction, once per
  // scanned asset. The actor and reservation reads are cached within the
  // loop, and the notes and events are written in batches after it, so the
  // atomic reservation claim is the only round trip each asset costs.
  it("writes one batch of notes and events, and reads the actor and each reservation once", async () => {
    expect.assertions(9);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 5,
      fulfilledQuantity: 0,
      fulfilledAt: null,
      assetModel: { name: "Dell Latitude 5550" },
    });

    const result = await fulfilModelRequestsForAssets({
      bookingId: BOOKING_ID,
      assets: [asset("a1"), asset("a2"), asset("a3")],
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    expect(result.size).toBe(3);
    // One actor lookup for the call, not one per assigned unit.
    expect(getUserByID).toHaveBeenCalledTimes(1);
    // One reservation read per model. The claim simulator also reads through
    // this mock, but with no arguments, so only the service's reads carry a
    // `where`.
    const serviceReads = vitest
      .mocked(db.bookingModelRequest.findUnique)
      .mock.calls.filter((call) => call[0] !== undefined);
    expect(serviceReads).toHaveLength(1);
    // The same three notes, in one statement, in scan order.
    expect(db.bookingNote.create).not.toHaveBeenCalled();
    expect(db.bookingNote.createMany).toHaveBeenCalledTimes(1);
    const notes = vitest.mocked(db.bookingNote.createMany).mock.calls[0][0]
      ?.data as Array<{ content: string; createdAt: Date }>;
    expect(notes.map((note) => note.content.match(/Asset (a\d)/)?.[1])).toEqual(
      ["a1", "a2", "a3"]
    );
    // The feed orders notes by `createdAt`, so one shared timestamp would
    // shuffle them. Each later unit gets a later stamp.
    expect(
      notes.every(
        (note, index) =>
          index === 0 ||
          note.createdAt.getTime() > notes[index - 1].createdAt.getTime()
      )
    ).toBe(true);
    // And the per-unit events, in one statement too: one FULFILLED per
    // claimed asset, in scan order. A completed reservation would add a
    // CHANGED event as well, so only the FULFILLED ones are counted.
    expect(db.activityEvent.create).not.toHaveBeenCalled();
    const eventWrites = vitest.mocked(db.activityEvent.createMany).mock.calls;
    const fulfilled = (
      eventWrites.flatMap((call) => call[0]?.data ?? []) as Array<{
        action: string;
        assetId: string | null;
      }>
    ).filter((event) => event.action === "BOOKING_MODEL_REQUEST_FULFILLED");
    expect({
      writes: eventWrites.length,
      assetIds: fulfilled.map((event) => event.assetId),
    }).toEqual({ writes: 1, assetIds: ["a1", "a2", "a3"] });
  });

  // Notes written after this batch (the save's "added assets" note) take the
  // database default stamp, and the feed sorts by `createdAt` desc. A batch
  // stamped forward from now would sort above them on a large scan.
  it("never stamps a batched note later than now", async () => {
    expect.assertions(2);
    const now = new Date("2026-10-28T12:00:00.000Z");
    // why: the stamps derive from the clock; freeze only `Date` so promises
    // and the claim simulator still run normally.
    vitest.useFakeTimers({ toFake: ["Date"] });
    vitest.setSystemTime(now);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 5,
      fulfilledQuantity: 0,
      fulfilledAt: null,
      assetModel: { name: "Dell Latitude 5550" },
    });

    try {
      await fulfilModelRequestsForAssets({
        bookingId: BOOKING_ID,
        assets: [asset("a1"), asset("a2"), asset("a3")],
        organizationId: ORG_ID,
        userId: USER_ID,
        tx,
      });
    } finally {
      vitest.useRealTimers();
    }

    const stamps = (
      vitest.mocked(db.bookingNote.createMany).mock.calls[0][0]?.data as Array<{
        createdAt: Date;
      }>
    ).map((note) => note.createdAt.getTime());
    // The range ends at now, one millisecond apart, so scan order holds.
    expect(stamps[stamps.length - 1]).toBe(now.getTime());
    expect(stamps).toEqual([
      now.getTime() - 2,
      now.getTime() - 1,
      now.getTime(),
    ]);
  });

  it("fulfils even when the caller threads no actor through", async () => {
    expect.assertions(2);
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 1,
      fulfilledQuantity: 0,
      fulfilledAt: null,
      assetModel: { name: "Dell Latitude 5550" },
    });

    // `api/assets.add-to-booking` omits `userId` because it writes its own
    // user-attributed note. Fulfilment must not depend on attribution: a
    // reservation that survived for want of an actor would hard-block
    // check-out.
    const result = await fulfilModelRequestsForAssets({
      bookingId: BOOKING_ID,
      assets: [asset("asset-1")],
      organizationId: ORG_ID,
      tx,
    });

    expect(result).toEqual(new Map([["asset-1", "req-1"]]));
    // The note is still written, in the system voice.
    expect(db.bookingNote.createMany).toHaveBeenCalled();
  });
});

/**
 * The unit claim under concurrency.
 *
 * Nothing exercised this before: the previous test asserted the update PAYLOAD
 * (`{ increment: 1 }`), which says nothing about what happens when two
 * transactions race. That gap is how a fix for the lost update shipped while
 * introducing a worse failure — a row delivered in full but never stamped,
 * invisible to every UI surface and still hard-blocking check-out.
 */
describe("materializeModelRequestForAsset — concurrent claims", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tx = db as any;

  const asset = {
    id: "asset-1",
    title: "Laptop #1",
    assetModelId: MODEL_ID,
    type: AssetType.INDIVIDUAL,
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    installClaimSimulator();
  });

  it("refuses the claim when another transaction took the last unit", async () => {
    expect.assertions(2);

    // Staged as already full — the same state a concurrent transaction leaves
    // behind after taking the final unit between our read and our write.
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockResolvedValue({
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 1,
      fulfilledQuantity: 1,
      fulfilledAt: null,
      assetModel: { name: "Dell Latitude 5550" },
    });

    const result = await materializeModelRequestForAsset({
      bookingId: BOOKING_ID,
      asset,
      organizationId: ORG_ID,
      userId: USER_ID,
      tx,
    });

    // The loser reports no match, so its asset lands as an ordinary add rather
    // than over-filling the reservation to 2/1.
    expect(result).toEqual({ matched: false });
    // And writes no note — a countdown line for a unit it never claimed would
    // put a lie in the activity feed.
    expect(db.bookingNote.create).not.toHaveBeenCalled();
  });

  it("never leaves a request delivered-in-full but unstamped", async () => {
    expect.assertions(2);

    const row = {
      id: "req-1",
      bookingId: BOOKING_ID,
      assetModelId: MODEL_ID,
      quantity: 2,
      fulfilledQuantity: 0,
      fulfilledAt: null as Date | null,
      assetModel: { name: "Dell Latitude 5550" },
    };
    // @ts-expect-error mocked
    db.bookingModelRequest.findUnique.mockImplementation(() =>
      Promise.resolve(row)
    );

    // Two claims against one 2-unit reservation.
    for (const id of ["asset-1", "asset-2"]) {
      await materializeModelRequestForAsset({
        bookingId: BOOKING_ID,
        asset: { ...asset, id },
        organizationId: ORG_ID,
        userId: USER_ID,
        tx,
      });
    }

    expect(row.fulfilledQuantity).toBe(2);
    // The unrecoverable state: full by unit count, no stamp. The UI hides it
    // (`2 < 2` is false) while the checkout guard blocks on it, and
    // `removeBookingModelRequest` refuses to delete it. Nothing to click.
    expect(row.fulfilledAt).not.toBeNull();
  });
});

describe("assertModelUnitsNotReservedElsewhere", () => {
  const OTHER_MODEL_ID = "model-0";
  const NEW_UNIT = {
    id: "asset-new",
    title: "Suturing Practice Pad",
    assetModelId: MODEL_ID,
  };
  const SECOND_NEW_UNIT = {
    id: "asset-new-2",
    title: "Arterial Puncture Simulator",
    assetModelId: MODEL_ID,
  };

  type RequestRow = {
    assetModelId: string;
    quantity: number;
    fulfilledQuantity: number;
  };

  /**
   * The guard reads `bookingModelRequest.findMany` twice for different
   * questions — what this booking is still owed, and what OTHER bookings are —
   * so the stub answers by the scope of the `where`, which is the same thing
   * that distinguishes them in the service.
   */
  let ownRequestRows: RequestRow[] = [];
  let foreignRequestRows: RequestRow[] = [];

  /** Stages a pool: total units, held in custody, other bookings' claims. */
  function stagePool({
    total,
    inCustody = 0,
    reservedElsewhere = 0,
    requestedElsewhere = 0,
  }: {
    total: number;
    inCustody?: number;
    reservedElsewhere?: number;
    requestedElsewhere?: number;
  }) {
    stageTotal(total);
    stageInCustody(inCustody);
    stageReservedConcrete(reservedElsewhere);
    stageReservedViaRequest(requestedElsewhere, 0);
    // A pool the guard would refuse against is a pool somebody has reserved;
    // the same number has to be visible to the lookup that decides whether
    // the model is worth measuring at all.
    stageReservedElsewhere(
      requestedElsewhere > 0 ? { [MODEL_ID]: requestedElsewhere } : {}
    );
  }

  /** Stages what OTHER bookings are still owed, per model. */
  function stageReservedElsewhere(outstandingByModel: Record<string, number>) {
    foreignRequestRows = Object.entries(outstandingByModel).map(
      ([assetModelId, quantity]) => ({
        assetModelId,
        quantity,
        fulfilledQuantity: 0,
      })
    );
  }

  /** Same, for reservations other bookings have partly or fully received. */
  function stageReservedElsewhereFulfilled(
    byModel: Record<string, { quantity: number; fulfilled: number }>
  ) {
    foreignRequestRows = Object.entries(byModel).map(
      ([assetModelId, { quantity, fulfilled }]) => ({
        assetModelId,
        quantity,
        fulfilledQuantity: fulfilled,
      })
    );
  }

  /** Stages this booking's own outstanding request for `MODEL_ID`. */
  function stageOwnRequest(quantity: number, fulfilledQuantity = 0) {
    ownRequestRows = [{ assetModelId: MODEL_ID, quantity, fulfilledQuantity }];
  }

  /** Stages units of `MODEL_ID` this booking already holds by name. */
  function stageHeldUnits(assetIds: string[], inCustodyIds: string[] = []) {
    // @ts-expect-error mocked
    db.asset.findMany.mockResolvedValue(
      assetIds.map((assetId) => ({
        id: assetId,
        assetModelId: MODEL_ID,
        custody: inCustodyIds.includes(assetId) ? [{ id: "custody-1" }] : [],
      }))
    );
  }

  function guard(
    assets: Array<{ id: string; title: string; assetModelId: string | null }>,
    {
      status = BookingStatus.RESERVED,
      window = { from, to },
      windowChanged = false,
      departingUnitsOnly = false,
      revealOtherBookings,
      userId,
      hints,
    }: {
      status?: BookingStatus;
      window?: { from: Date | null; to: Date | null };
      windowChanged?: boolean;
      departingUnitsOnly?: boolean;
      revealOtherBookings?: boolean;
      userId?: string;
      hints?: { locale: string; timeZone: string };
    } = {}
  ) {
    return assertModelUnitsNotReservedElsewhere({
      assets,
      bookingId: BOOKING_ID,
      bookingStatus: status,
      windowChanged,
      departingUnitsOnly,
      organizationId: ORG_ID,
      from: window.from,
      to: window.to,
      // why: the mocked `db` stands in for the interactive transaction, the
      // same way `$transaction` hands the callback `db` in this file.
      tx: db as never,
      revealOtherBookings,
      userId,
      hints,
    });
  }

  beforeEach(() => {
    vitest.clearAllMocks();
    // The org-scoped lock finds every model it is asked for.
    stageEveryModelLockable();
    ownRequestRows = [];
    foreignRequestRows = [];
    // @ts-expect-error mocked
    db.bookingModelRequest.findMany.mockImplementation((args) =>
      Promise.resolve(
        // The foreign lookup excludes this booking; the own-request read
        // scopes to it.
        (args as { where?: { bookingId?: { not?: string } } })?.where?.bookingId
          ?.not
          ? foreignRequestRows
          : ownRequestRows
      )
    );
    // @ts-expect-error mocked
    db.asset.findMany.mockResolvedValue([]);
    // @ts-expect-error mocked
    db.assetModel.findMany.mockResolvedValue([
      { id: MODEL_ID, name: "Dell Latitude 5550" },
      { id: OTHER_MODEL_ID, name: "Arterial Puncture Simulator" },
    ]);
    stagePool({ total: 3 });
  });

  it("does nothing when the booking has no dates yet", async () => {
    expect.assertions(2);
    stagePool({ total: 3, requestedElsewhere: 3 });

    await guard([NEW_UNIT], { window: { from: null, to: null } });

    // Nothing to overlap, so no lock is taken and no pool is measured.
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.asset.groupBy).not.toHaveBeenCalled();
  });

  it("ignores assets that have no model", async () => {
    expect.assertions(2);
    stagePool({ total: 3, requestedElsewhere: 3 });

    await guard([{ ...NEW_UNIT, assetModelId: null }]);

    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.asset.groupBy).not.toHaveBeenCalled();
  });

  it("locks every model, in sorted order, before measuring any pool", async () => {
    expect.assertions(3);
    // Both models are contested, so both are measured and the ordering the
    // lock guarantees is observable.
    stageReservedElsewhere({ "model-a": 1, "model-b": 1 });

    await guard([
      { id: "asset-b", title: "B", assetModelId: "model-b" },
      { id: "asset-a", title: "A", assetModelId: "model-a" },
    ]);

    // Values follow the template: [model ids, organizationId].
    expect(lockedAssetModelIds()).toEqual(["model-a", "model-b"]);
    expect(
      rawStatements().every((statement) => statement.values[1] === ORG_ID)
    ).toBe(true);

    const statements = rawStatements();
    const lastLock = statements[statements.length - 1].order;
    const firstRead = (db.asset.groupBy as ReturnType<typeof vitest.fn>).mock
      .invocationCallOrder[0];
    expect(lastLock).toBeLessThan(firstRead);
  });

  it("refuses a model that is not in the caller's workspace", async () => {
    expect.assertions(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (db.$queryRaw as any).mockResolvedValue([]);

    await expect(guard([NEW_UNIT])).rejects.toMatchObject({ status: 404 });
    expect(db.asset.groupBy).not.toHaveBeenCalled();
  });

  it("refuses a unit when other bookings' model reservations leave none free", async () => {
    expect.assertions(5);
    // Three units, one in custody, two promised to other bookings by model.
    stagePool({ total: 3, inCustody: 1, requestedElsewhere: 2 });

    const error = await guard([NEW_UNIT], { revealOtherBookings: true }).catch(
      (cause) => cause
    );

    expect(error).toBeInstanceOf(ShelfError);
    expect(error).toMatchObject({ status: 400, shouldBeCaptured: false });
    // Written for the person who has to free a unit: what this booking needs,
    // the day the pool runs out, and who holds it then.
    expect(error.message).toContain(
      '"Dell Latitude 5550": this booking needs 1 unit by name, but on May 1, 2026 only 0 of 3 are free: 1 unit in custody, 2 units reserved by model for "Other booking".'
    );
    expect(error.message).toContain(
      "assign a specific unit to the reservation named above"
    );
    expect(db.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { not: BOOKING_ID } }),
      })
    );
  });

  it("keeps other bookings' ids and names out of the error payload", async () => {
    expect.assertions(3);
    // The HTTP layer serialises `additionalData` for any role. A user who may
    // only see their own bookings reads the name in the message, never a
    // structured list of other people's booking ids.
    stagePool({ total: 3, inCustody: 1, requestedElsewhere: 2 });

    const error = await guard([NEW_UNIT]).catch((cause) => cause);

    const shortfall = error.additionalData.shortfalls[0];
    expect(JSON.stringify(error.additionalData)).not.toContain(
      OTHER_BOOKING.id
    );
    expect(shortfall.availability.peak).toBeUndefined();
    expect(shortfall.availability.peakAt).toEqual(from);
  });

  it("keeps the bookings holding late units out of the error payload", async () => {
    expect.assertions(2);
    // Three units: two promised to another booking in the window, and one
    // free but still out on a booking that ended in April. Two units by name
    // do not fit, and the refusal says a unit is late without saying where.
    stagePool({ total: 3, requestedElsewhere: 2 });
    stageOtherBookings([
      {
        ...OTHER_BOOKING,
        modelRequests: [
          { assetModelId: MODEL_ID, quantity: 2, fulfilledQuantity: 0 },
        ],
      },
      {
        id: "booking-late",
        name: "Late shoot",
        from: new Date("2026-04-01T09:00:00Z"),
        to: new Date("2026-04-02T09:00:00Z"),
        bookingAssets: [
          {
            assetId: "unit-late",
            checkedOutAt: new Date("2026-04-01T09:00:00Z"),
            checkedInAt: null,
            asset: { assetModelId: MODEL_ID },
          },
        ],
      },
    ]);

    const error = await guard([
      NEW_UNIT,
      { ...NEW_UNIT, id: "asset-new-2" },
    ]).catch((cause) => cause);

    expect(error.additionalData.shortfalls[0].availability.notReturned).toEqual(
      { count: 1, bookings: [] }
    );
    expect(JSON.stringify(error.additionalData)).not.toContain("Late shoot");
  });

  it("does not name other bookings to a user who may not see them", async () => {
    expect.assertions(4);
    stagePool({ total: 3, inCustody: 1, requestedElsewhere: 2 });

    const error = await guard([NEW_UNIT], {
      revealOtherBookings: false,
    }).catch((cause) => cause);

    expect(error).toMatchObject({ status: 400 });
    expect(error.message).not.toContain(OTHER_BOOKING.name);
    expect(error.message).toContain(
      "2 units reserved by model for other bookings."
    );
    // The remedy cannot point at a reservation the reader was not shown.
    expect(error.message).not.toContain("named above");
  });

  it("names other bookings to a user who may see them", async () => {
    expect.assertions(2);
    stagePool({ total: 3, inCustody: 1, requestedElsewhere: 2 });

    const error = await guard([NEW_UNIT], {
      revealOtherBookings: true,
    }).catch((cause) => cause);

    expect(error.message).toContain(`for "${OTHER_BOOKING.name}"`);
    expect(error.message).toContain("the reservation named above");
  });

  it("names the peak day in the request's locale and time zone", async () => {
    expect.assertions(2);
    // The window opens at 22:00 UTC on 1 May, inside the other booking's
    // claim, so the pool peaks then: already 2 May in Auckland (UTC+12).
    const lateUtc = {
      from: new Date("2026-05-01T22:00:00Z"),
      to: new Date("2026-05-05T18:00:00Z"),
    };
    stagePool({ total: 3, inCustody: 1, requestedElsewhere: 2 });

    const error = await guard([NEW_UNIT], {
      window: lateUtc,
      hints: { locale: "en-GB", timeZone: "Pacific/Auckland" },
    }).catch((cause) => cause);

    expect(error.message).toContain("but on 2 May 2026 only 0 of 3 are free");
    expect(error.message).not.toContain("1 May");
  });

  it("falls back to the UTC day when the hinted time zone is invalid", async () => {
    expect.assertions(3);
    stagePool({ total: 3, inCustody: 1, requestedElsewhere: 2 });

    const error = await guard([NEW_UNIT], {
      hints: { locale: "en-GB", timeZone: "Not/AZone" },
    }).catch((cause) => cause);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error).toMatchObject({ status: 400, shouldBeCaptured: false });
    expect(error.message).toContain("but on May 1, 2026 only 0 of 3 are free");
  });

  it("names the peak day in the acting user's own date preference", async () => {
    expect.assertions(2);
    stagePool({ total: 3, inCustody: 1, requestedElsewhere: 2 });
    // @ts-expect-error mocked
    db.user.findFirst.mockResolvedValueOnce({
      dateFormat: "DD_MM_YYYY",
      timeFormat: "H24",
      weekStart: "MONDAY",
      timeZone: "UTC",
    });

    const error = await guard([NEW_UNIT], { userId: USER_ID }).catch(
      (cause) => cause
    );

    expect(error.message).toContain("but on 01/05/2026 only 0 of 3 are free");
    expect(db.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: USER_ID } })
    );
  });

  it("falls back to the default day format when the user's preferences cannot be read", async () => {
    expect.assertions(2);
    stagePool({ total: 3, inCustody: 1, requestedElsewhere: 2 });
    // @ts-expect-error mocked
    db.user.findFirst.mockRejectedValueOnce(new Error("connection lost"));

    const error = await guard([NEW_UNIT], { userId: USER_ID }).catch(
      (cause) => cause
    );

    expect(error).toMatchObject({ status: 400, shouldBeCaptured: false });
    expect(error.message).toContain("but on May 1, 2026 only 0 of 3 are free");
  });

  it("reads no date preferences when the unit fits", async () => {
    expect.assertions(2);
    stagePool({ total: 3, requestedElsewhere: 1 });

    await expect(
      guard([NEW_UNIT], { userId: USER_ID })
    ).resolves.toBeUndefined();
    expect(db.user.findFirst).not.toHaveBeenCalled();
  });

  it("does not pretend an over-committed pool's deductions add up to its size", async () => {
    expect.assertions(2);
    // Three units: one in custody, two named elsewhere, two more owed by
    // model. Five units are claimed against a pool of three.
    stagePool({
      total: 3,
      inCustody: 1,
      reservedElsewhere: 2,
      requestedElsewhere: 2,
    });

    const error = await guard([NEW_UNIT]).catch((cause) => cause);

    expect(error.message).toContain(
      "but on May 1, 2026 none are free: 5 units are claimed against a pool of 3 (1 unit in custody, 2 units on other bookings, 2 units reserved by model for other bookings)."
    );
    expect(error.message).not.toContain("0 of 3 are free");
  });

  it("does not charge a unit in custody again when another booking names it", async () => {
    expect.assertions(1);
    // Three units. One is in custody AND named on another booking; one more
    // is owed by model elsewhere. That is two units taken, one free, so the
    // new unit fits. Counting the custody unit a second time as a named one
    // would leave nothing free.
    stagePool({ total: 3, inCustody: 1 });
    stageOtherBookings([
      {
        ...OTHER_BOOKING,
        bookingAssets: [
          {
            assetId: `${MODEL_ID}-custody-1`,
            asset: { assetModelId: MODEL_ID },
          },
        ],
        modelRequests: [
          { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
        ],
      },
    ]);
    stageReservedElsewhere({ [MODEL_ID]: 1 });

    await expect(guard([NEW_UNIT])).resolves.toBeUndefined();
  });

  it("fits an extension beside claims that hand the pool's units from job to job", async () => {
    expect.assertions(1);
    // Three units. Over the added days the other bookings hold, in turn, one
    // unit each (three rows, the whole pool on paper) and one of them is also
    // owed a unit by model for its own span. At no instant are more than two
    // taken, so the one unit this booking keeps for the added days fits.
    const day = (d: number) => new Date(`2026-05-0${d}T09:00:00Z`);
    const addedDays = { from: day(1), to: day(5) };
    stagePool({ total: 3 });
    const unitOf = (assetId: string) => ({
      assetId,
      asset: { assetModelId: MODEL_ID },
    });
    stageOtherBookings([
      {
        id: "a",
        name: "A",
        from: day(1),
        to: day(2),
        bookingAssets: [unitOf("u-a")],
      },
      {
        id: "b",
        name: "B",
        from: day(2),
        to: day(3),
        bookingAssets: [unitOf("u-b")],
        modelRequests: [
          { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
        ],
      },
      {
        id: "c",
        name: "C",
        from: day(4),
        to: day(5),
        bookingAssets: [unitOf("u-c")],
      },
    ]);
    foreignRequestRows = [
      { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
    ];
    stageHeldUnits([NEW_UNIT.id]);

    await expect(
      guard([NEW_UNIT], { windowChanged: true, window: addedDays })
    ).resolves.toBeUndefined();
  });

  describe("a check-out before the planned start", () => {
    /** Units of the model, each scanned at the check-out. */
    const scanned = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `asset-scan-${index}`,
        title: `Laptop ${index}`,
        assetModelId: MODEL_ID,
      }));

    beforeEach(() => {
      // Five units; another booking reserves three by model for the stretch
      // before this booking's start. This booking requests three by model.
      stagePool({ total: 5, requestedElsewhere: 3 });
      stageOwnRequest(3);
    });

    it("lets one scanned unit leave although the request's other two are unassigned", async () => {
      stageHeldUnits(["asset-scan-0"]);

      await expect(
        guard(scanned(1), { departingUnitsOnly: true })
      ).resolves.toBeUndefined();
    });

    it("does not charge units the booking holds by name for later", async () => {
      // The booking holds three units by name and scans one; the other two
      // stay on the shelf until the planned start.
      stageHeldUnits(["asset-scan-0", "asset-later-1", "asset-later-2"]);

      await expect(
        guard(scanned(1), { departingUnitsOnly: true })
      ).resolves.toBeUndefined();
    });

    it("refuses when the scanned units themselves exceed what is free before the start", async () => {
      expect.assertions(2);
      stageHeldUnits(["asset-scan-0", "asset-scan-1", "asset-scan-2"]);

      const error = await guard(scanned(3), { departingUnitsOnly: true }).catch(
        (cause) => cause
      );

      expect(error).toBeInstanceOf(ShelfError);
      expect(error.message).toContain(
        '"Dell Latitude 5550": this booking needs 3 units by name, but'
      );
    });

    it("discounts a departing unit a custodian holds, which the pool already left out", async () => {
      // Of four units, two go to the reservation elsewhere and one to a
      // custodian, so one is free. The booking has two units off the shelf,
      // one of them the custodian's, so it takes only that free one.
      stagePool({ total: 4, inCustody: 1, requestedElsewhere: 2 });
      stageHeldUnits(["asset-scan-0", "asset-scan-1"], ["asset-scan-0"]);

      await expect(
        guard(scanned(2), { departingUnitsOnly: true })
      ).resolves.toBeUndefined();
    });

    it("charges a departing unit whatever custodian holds another unit kept for later", async () => {
      expect.assertions(1);
      // Of four units, three go to the reservation elsewhere and one to a
      // custodian, so none is free. The custodian's unit stays on this
      // booking for later; the one scanned now is not discounted by it.
      stagePool({ total: 4, inCustody: 1, requestedElsewhere: 3 });
      stageHeldUnits(["asset-scan-0", "asset-later-1"], ["asset-later-1"]);

      await expect(
        guard(scanned(1), { departingUnitsOnly: true })
      ).rejects.toMatchObject({ status: 400 });
    });

    it("still charges the unassigned remainder when the start itself moves to now", async () => {
      stageHeldUnits(["asset-scan-0"]);

      await expect(
        guard(scanned(1), { windowChanged: true })
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  it("does not charge an extension for an out-of-service unit the booking has out", async () => {
    // The model has two units. This ongoing booking has one of them out, and
    // that unit was taken out of service, so the pool is the other unit
    // alone, and another booking is owed it over the added days: nothing is
    // free. The booking's own unit is not in that pool, so extending it takes
    // nothing a reservation could draw on.
    stagePool({ total: 1, requestedElsewhere: 1 });
    // @ts-expect-error mocked
    db.asset.findMany.mockResolvedValue([
      {
        id: NEW_UNIT.id,
        assetModelId: MODEL_ID,
        outOfServiceAt: new Date("2026-03-01T09:00:00.000Z"),
        custody: [],
      },
    ]);

    await expect(
      guard([NEW_UNIT], {
        status: BookingStatus.ONGOING,
        windowChanged: true,
      })
    ).resolves.toBeUndefined();
  });

  it("refuses the same extension when the unit the booking has out is in service", async () => {
    // The same pool, but the booking's unit is a unit of it: the extension
    // keeps the one unit the other booking is owed.
    stagePool({ total: 1, requestedElsewhere: 1 });
    stageHeldUnits([NEW_UNIT.id]);

    await expect(
      guard([NEW_UNIT], {
        status: BookingStatus.ONGOING,
        windowChanged: true,
      })
    ).rejects.toMatchObject({ status: 400 });
  });

  it("names custody and units booked by name elsewhere when they shrink the pool", async () => {
    expect.assertions(2);
    // Three units: one in custody, one booked by name on another booking,
    // one reserved by model elsewhere. Nothing is free for this unit.
    stagePool({
      total: 3,
      inCustody: 1,
      reservedElsewhere: 1,
      requestedElsewhere: 1,
    });

    const error = await guard([NEW_UNIT], { revealOtherBookings: true }).catch(
      (cause) => cause
    );

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.message).toContain(
      'only 0 of 3 are free: 1 unit in custody, 1 unit on other bookings, 1 unit reserved by model for "Other booking".'
    );
  });

  it("allows a unit that fits beside the other bookings' reservations", async () => {
    expect.assertions(2);
    // Three units, one promised elsewhere: two are free.
    stagePool({ total: 3, requestedElsewhere: 1 });

    await expect(guard([NEW_UNIT])).resolves.toBeUndefined();
    // Model names are only read to build a refusal.
    expect(db.assetModel.findMany).not.toHaveBeenCalled();
  });

  it("counts the units this booking already holds of the model with the new ones", async () => {
    expect.assertions(2);
    // Three units, two promised elsewhere: one is free. The booking already
    // holds one unit of the model, so a second one does not fit.
    stagePool({ total: 3, requestedElsewhere: 2 });
    stageHeldUnits(["asset-held"]);

    const error = await guard([NEW_UNIT]).catch((cause) => cause);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.message).toContain(
      '"Dell Latitude 5550": this booking needs 2 units by name'
    );
  });

  it("counts a unit already on the draft once when the reserve transition re-validates it", async () => {
    expect.assertions(2);
    stagePool({ total: 3, requestedElsewhere: 2 });
    stageHeldUnits([NEW_UNIT.id]);

    // One physical unit is one claim however many times it is named, and a
    // draft's whole footprint is measured because it holds nothing yet.
    await expect(
      guard([NEW_UNIT], { status: BookingStatus.DRAFT })
    ).resolves.toBeUndefined();
    expect(db.asset.groupBy).toHaveBeenCalled();
  });

  it("never refuses an active booking a unit that fulfils its own request", async () => {
    expect.assertions(4);
    // The pool is already over-committed by other bookings, but this unit
    // answers a promise the booking already holds; it takes nothing new.
    stagePool({ total: 3, requestedElsewhere: 3 });
    stageOwnRequest(2);

    await expect(guard([NEW_UNIT])).resolves.toBeUndefined();
    expect(db.bookingModelRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          bookingId: BOOKING_ID,
          fulfilledAt: null,
        }),
      })
    );
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.asset.groupBy).not.toHaveBeenCalled();
  });

  it("measures the units an active booking adds beyond its own request", async () => {
    expect.assertions(2);
    // One unit still promised to this booking, two units added: the second
    // is a new claim, and the pool has one free unit for both of them.
    stagePool({ total: 3, requestedElsewhere: 2 });
    stageOwnRequest(1);

    const error = await guard([NEW_UNIT, SECOND_NEW_UNIT]).catch(
      (cause) => cause
    );

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.message).toContain(
      '"Dell Latitude 5550": this booking needs 2 units by name, but on May 1, 2026 only 1 of 3 are free: 2 units reserved by model for other bookings.'
    );
  });

  it("leaves an active booking alone when nothing is added and the window is the same", async () => {
    expect.assertions(1);
    // The booking already names one unit and is promised one more; the pool
    // is over-committed, but this write adds nothing.
    stagePool({ total: 3, requestedElsewhere: 2 });
    stageOwnRequest(1);
    stageHeldUnits([NEW_UNIT.id]);

    await expect(guard([NEW_UNIT])).resolves.toBeUndefined();
  });

  it("measures the whole footprint again when an active booking's window changes", async () => {
    expect.assertions(2);
    // Same booking, extended into dates where the pool has one free unit for
    // the one it names and the one still promised to it.
    stagePool({ total: 3, requestedElsewhere: 2 });
    stageOwnRequest(1);
    stageHeldUnits([NEW_UNIT.id]);

    const error = await guard([NEW_UNIT], { windowChanged: true }).catch(
      (cause) => cause
    );

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.message).toContain(
      '"Dell Latitude 5550": this booking needs 1 unit by name and 1 unit still to assign from its own reservation, but on May 1, 2026 only 1 of 3 are free: 2 units reserved by model for other bookings.'
    );
  });

  it("makes a draft fit the units of its own request that stay unassigned", async () => {
    expect.assertions(2);
    // The draft promises itself two units and names one: it would need that
    // unit plus one more, and the pool has one free unit.
    stagePool({ total: 3, requestedElsewhere: 2 });
    stageOwnRequest(2);

    const error = await guard([NEW_UNIT], {
      status: BookingStatus.DRAFT,
    }).catch((cause) => cause);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.message).toContain(
      '"Dell Latitude 5550": this booking needs 1 unit by name and 1 unit still to assign from its own reservation, but on May 1, 2026 only 1 of 3 are free: 2 units reserved by model for other bookings.'
    );
  });

  it("leaves a model alone that no other booking is owed units of", async () => {
    expect.assertions(3);
    // Three units, one of them in a custodian's hands, and the booking names
    // all three. Nobody has reserved the model, so nothing can be
    // over-committed by naming its units — and the custody deduction the pool
    // carries for display must not turn into a refusal here.
    stagePool({ total: 3, inCustody: 1, requestedElsewhere: 0 });

    await expect(
      guard([NEW_UNIT, SECOND_NEW_UNIT, { ...NEW_UNIT, id: "asset-new-3" }], {
        status: BookingStatus.DRAFT,
      })
    ).resolves.toBeUndefined();
    // Measuring it at all would be wasted work: this is the shape of every
    // write in a workspace that does not reserve by model.
    expect(db.asset.groupBy).not.toHaveBeenCalled();
    expect(db.assetModel.findMany).not.toHaveBeenCalled();
  });

  it("leaves a model alone once every reserved unit has been assigned", async () => {
    expect.assertions(2);
    stagePool({ total: 1, requestedElsewhere: 1 });
    // The other booking's reservation is fully delivered, so it is owed
    // nothing and competes for nothing.
    stageReservedElsewhereFulfilled({
      [MODEL_ID]: { quantity: 2, fulfilled: 2 },
    });

    await expect(
      guard([NEW_UNIT], { status: BookingStatus.DRAFT })
    ).resolves.toBeUndefined();
    expect(db.asset.groupBy).not.toHaveBeenCalled();
  });

  it("does not charge a named unit that a custodian already holds", async () => {
    expect.assertions(2);
    // Three units, one in custody, two promised elsewhere. The booking holds
    // the in-custody unit and nothing else: the pool subtracted that unit
    // before this booking touched it, so its claim on the free units is zero.
    stagePool({ total: 3, inCustody: 1, requestedElsewhere: 2 });
    stageHeldUnits(["asset-held"], ["asset-held"]);

    await expect(
      guard([{ id: "asset-held", title: "Held", assetModelId: MODEL_ID }], {
        status: BookingStatus.DRAFT,
      })
    ).resolves.toBeUndefined();
    expect(db.asset.groupBy).toHaveBeenCalled();
  });

  it("still refuses units beyond the ones a custodian holds", async () => {
    expect.assertions(2);
    // Same pool, but the booking also names a free unit — and there is none
    // left for it once the reservation is served.
    stagePool({ total: 3, inCustody: 1, requestedElsewhere: 2 });
    stageHeldUnits(["asset-held"], ["asset-held"]);

    const error = await guard([NEW_UNIT], {
      status: BookingStatus.DRAFT,
    }).catch((cause) => cause);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.message).toContain('"Dell Latitude 5550"');
  });

  it("reads the booking's own units without filtering out kit-driven rows", async () => {
    expect.assertions(1);
    stagePool({ total: 3, requestedElsewhere: 1 });

    await guard([NEW_UNIT]).catch(() => undefined);

    // A kit member is a physical unit off the same pool, and the pool read
    // counts it that way for every other booking. Scoping this read to
    // standalone rows is what would let a booking hold one through a kit and
    // name another on top.
    expect(db.asset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          bookingAssets: { some: { bookingId: BOOKING_ID } },
        }),
      })
    );
  });

  it("says nothing about model reservations when none is the reason", async () => {
    expect.assertions(2);
    // Contested by a reservation that is already fully delivered on paper but
    // still outstanding by a unit, so the model is measured; custody is what
    // closes the pool. The sentence must not claim zero units are reserved.
    stagePool({ total: 2, inCustody: 1, requestedElsewhere: 1 });
    stageReservedElsewhereFulfilled({
      [MODEL_ID]: { quantity: 1, fulfilled: 0 },
    });
    stageReservedViaRequest(1, 1);

    const error = await guard([NEW_UNIT, SECOND_NEW_UNIT], {
      status: BookingStatus.DRAFT,
    }).catch((cause) => cause);

    expect(error.message).not.toContain("reserved by model");
    expect(error.message).toContain("only 1 of 2 are free: 1 unit in custody.");
  });

  it("names every model that does not fit in one refusal", async () => {
    expect.assertions(3);
    stagePool({ total: 1, requestedElsewhere: 1 });
    stageReservedElsewhere({ [MODEL_ID]: 1, [OTHER_MODEL_ID]: 1 });

    const error = await guard([
      NEW_UNIT,
      { id: "asset-other", title: "Other", assetModelId: OTHER_MODEL_ID },
    ]).catch((cause) => cause);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.message).toContain('"Dell Latitude 5550"');
    expect(error.message).toContain('"Arterial Puncture Simulator"');
  });

  it("locks and measures any number of contested models in a fixed number of statements", async () => {
    expect.assertions(6);
    // Three contested models, each with room for the unit named on it.
    stagePool({ total: 5, requestedElsewhere: 1 });
    stageReservedElsewhere({ "model-a": 1, "model-b": 1, "model-c": 1 });

    await expect(
      guard([
        { id: "asset-c", title: "C", assetModelId: "model-c" },
        { id: "asset-a", title: "A", assetModelId: "model-a" },
        { id: "asset-b", title: "B", assetModelId: "model-b" },
      ])
    ).resolves.toBeUndefined();

    // Call counts are the invariant here: the guard runs inside an
    // interactive transaction, where every statement is a sequential round
    // trip, so the count must not grow with the number of models.
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(lockedAssetModelIds()).toEqual(["model-a", "model-b", "model-c"]);
    expect(db.asset.groupBy).toHaveBeenCalledTimes(1);
    expect(db.custody.findMany).toHaveBeenCalledTimes(1);
    expect(db.booking.findMany).toHaveBeenCalledTimes(1);
  });

  it("reads the units the booking holds again once the model lock is held", async () => {
    expect.assertions(2);
    // Contested, so the claim is compared with the pool.
    stagePool({ total: 3, requestedElsewhere: 1 });

    await guard([NEW_UNIT]);

    // A take-out or put-back takes the same model lock, so only a read under
    // it sees the booking's units in the state the pool read sees them in.
    const modelLock = rawStatements().find((statement) =>
      statement.sql.includes('"AssetModel"')
    )!.order;
    const ownUnitReads = (db.asset.findMany as unknown as Mock).mock;
    expect(Math.max(...ownUnitReads.invocationCallOrder)).toBeGreaterThan(
      modelLock
    );
    expect(ownUnitReads.calls.at(-1)?.[0]).toMatchObject({
      where: { bookingAssets: { some: { bookingId: BOOKING_ID } } },
    });
  });

  it("refuses an extension that fits only because a held unit was put back between the guard's reads", async () => {
    expect.assertions(1);
    // The booking holds two units of the model, and one of them was taken out
    // of service while it was out. Another booking is owed two units. Before
    // the put-back, 0 of the 2 in-service units are free and the booking
    // claims 1; after it, 1 of 3 is free and the booking claims 2. Neither
    // state fits the extension.
    const brokenUnit = {
      id: "asset-broken",
      title: "Broken Pad",
      assetModelId: MODEL_ID,
    };
    const heldUnits = (brokenIsOutOfService: boolean) => [
      {
        id: brokenUnit.id,
        assetModelId: MODEL_ID,
        outOfServiceAt: brokenIsOutOfService
          ? new Date("2026-04-20T09:00:00Z")
          : null,
        custody: [],
      },
      {
        id: NEW_UNIT.id,
        assetModelId: MODEL_ID,
        outOfServiceAt: null,
        custody: [],
      },
    ];
    // The put-back commits after the guard's first read of the booking's
    // units and before its model lock, so the pool read counts the unit.
    stagePool({ total: 3, requestedElsewhere: 2 });
    (db.asset.findMany as unknown as Mock)
      .mockResolvedValueOnce(heldUnits(true))
      .mockResolvedValue(heldUnits(false));

    const error = await guard([brokenUnit, NEW_UNIT], {
      status: BookingStatus.ONGOING,
      windowChanged: true,
    }).catch((cause) => cause);

    expect(error?.message).toContain(
      '"Dell Latitude 5550": this booking needs 2 units by name, but on May 1, 2026 only 1 of 3 are free: 2 units reserved by model for other bookings.'
    );
  });
});

describe("assertOutstandingModelRequestsFit", () => {
  const OTHER_MODEL_ID = "model-0";

  type RequestRow = {
    assetModelId: string;
    quantity: number;
    fulfilledQuantity: number;
  };

  /** Stages a pool for every model the guard measures in the case. */
  function stagePool({
    total,
    inCustody = 0,
    namedElsewhere = 0,
    requestedElsewhere = 0,
  }: {
    total: number;
    inCustody?: number;
    /** Units of the model other bookings hold as concrete `BookingAsset` rows. */
    namedElsewhere?: number;
    /** Units other bookings are still owed by model. */
    requestedElsewhere?: number;
  }) {
    stageTotal(total);
    stageInCustody(inCustody);
    stageReservedConcrete(namedElsewhere);
    stageReservedViaRequest(requestedElsewhere, 0);
  }

  /** Stages the reservations this booking still carries. */
  function stageOwnRequests(rows: RequestRow[]) {
    // @ts-expect-error mocked
    db.bookingModelRequest.findMany.mockResolvedValue(rows);
  }

  /** Stages units this booking holds by name, and which of them are in custody. */
  function stageHeldUnits(
    assetIds: string[],
    { inCustodyIds = [] }: { inCustodyIds?: string[] } = {}
  ) {
    // @ts-expect-error mocked
    db.asset.findMany.mockImplementation((args: unknown) => {
      const requested =
        (args as { where?: { assetModelId?: { in?: string[] } } })?.where
          ?.assetModelId?.in ?? [];
      return Promise.resolve(
        assetIds.map((assetId) => ({
          id: assetId,
          assetModelId: requested[0] ?? MODEL_ID,
          custody: inCustodyIds.includes(assetId) ? [{ id: "custody-1" }] : [],
        }))
      );
    });
  }

  /** Every `AssetModel` id the guard locked, in the order it locked them. */
  function lockedModelIds() {
    return lockedAssetModelIds();
  }

  function guard({
    window = { from, to },
    action = "reserve booking",
    alsoLockAssetModelIds,
    revealOtherBookings,
    userId,
    hints,
  }: {
    window?: { from: Date | null; to: Date | null };
    action?: string;
    alsoLockAssetModelIds?: string[];
    revealOtherBookings?: boolean;
    userId?: string;
    hints?: { locale: string; timeZone: string };
  } = {}) {
    return assertOutstandingModelRequestsFit({
      bookingId: BOOKING_ID,
      organizationId: ORG_ID,
      from: window.from,
      to: window.to,
      action,
      alsoLockAssetModelIds,
      // why: the mocked `db` stands in for the interactive transaction, the
      // same way `$transaction` hands the callback `db` in this file.
      tx: db as never,
      revealOtherBookings,
      userId,
      hints,
    });
  }

  beforeEach(() => {
    vitest.clearAllMocks();
    // The org-scoped lock finds every model it is asked for.
    stageEveryModelLockable();
    stageOwnRequests([]);
    // @ts-expect-error mocked
    db.asset.findMany.mockResolvedValue([]);
    // @ts-expect-error mocked
    db.assetModel.findMany.mockResolvedValue([
      { id: MODEL_ID, name: "Dell Latitude 5550" },
      { id: OTHER_MODEL_ID, name: "Arterial Puncture Simulator" },
    ]);
    stagePool({ total: 3 });
  });

  it("does nothing when the booking has no dates yet", async () => {
    expect.assertions(2);
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 9, fulfilledQuantity: 0 },
    ]);

    await guard({ window: { from: null, to: null } });

    // Nothing to overlap, so the reservations are not even read.
    expect(db.bookingModelRequest.findMany).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it("reads only this workspace's reservations for this booking", async () => {
    expect.assertions(1);

    await guard();

    expect(db.bookingModelRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          bookingId: BOOKING_ID,
          booking: { organizationId: ORG_ID },
          fulfilledAt: null,
        }),
      })
    );
  });

  it("measures nothing when every reserved unit is already assigned", async () => {
    expect.assertions(2);
    // A pool with nothing free. The reservation is fully served by units the
    // booking holds by name, so it owes nothing and takes nothing more.
    stagePool({ total: 2, namedElsewhere: 2 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 2, fulfilledQuantity: 2 },
    ]);

    await expect(guard()).resolves.toBeUndefined();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it("locks every model, in sorted order, before measuring any pool", async () => {
    expect.assertions(3);
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
      { assetModelId: OTHER_MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
    ]);

    await guard();

    // Values follow the template: [model ids, organizationId].
    expect(lockedModelIds()).toEqual([OTHER_MODEL_ID, MODEL_ID]);
    expect(
      rawStatements().every((statement) => statement.values[1] === ORG_ID)
    ).toBe(true);

    const statements = rawStatements();
    const lastLock = statements[statements.length - 1].order;
    const firstRead = (db.asset.groupBy as ReturnType<typeof vitest.fn>).mock
      .invocationCallOrder[0];
    expect(lastLock).toBeLessThan(firstRead);
  });

  it("takes the caller's next models in the same lock pass", async () => {
    expect.assertions(1);
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
    ]);

    // The by-name guard measures `OTHER_MODEL_ID` after this one returns. A
    // second sorted pass could hold what a concurrent transaction waits for, so
    // both models are locked here, in one order.
    await guard({ alsoLockAssetModelIds: [OTHER_MODEL_ID] });

    expect(lockedModelIds()).toEqual([OTHER_MODEL_ID, MODEL_ID]);
  });

  it("refuses a model whose pool is fully booked by name elsewhere", async () => {
    expect.assertions(5);
    // Nobody else has RESERVED this model BY MODEL, so a guard that only
    // measured models with foreign reservations would wave this through. The
    // units are gone all the same: another booking holds all three by name.
    stagePool({ total: 3, namedElsewhere: 3, requestedElsewhere: 0 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 3, fulfilledQuantity: 0 },
    ]);

    const error = await guard().catch((cause) => cause);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error).toMatchObject({ status: 400, shouldBeCaptured: false });
    expect(error.message).toContain("Cannot reserve booking.");
    expect(error.message).toContain(
      '"Dell Latitude 5550": 3 units still to assign, but on May 1, 2026 only 0 of 3 are free: 3 units on other bookings.'
    );
    expect(error.message).toContain("Reduce them, or change the dates.");
  });

  it("allows outstanding units that still fit the free pool", async () => {
    expect.assertions(2);
    // Three units, one booked by name elsewhere: two are free and two are owed.
    stagePool({ total: 3, namedElsewhere: 1 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 2, fulfilledQuantity: 0 },
    ]);

    await expect(guard()).resolves.toBeUndefined();
    expect(db.asset.groupBy).toHaveBeenCalled();
  });

  it("counts only the units still unassigned on the booking's own reservation", async () => {
    expect.assertions(1);
    // Two free units, a reservation of four with two already delivered. The
    // delivered pair is named on the booking, so only the remaining two
    // compete; counting all four would refuse a booking that fits.
    stagePool({ total: 4, namedElsewhere: 2 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 4, fulfilledQuantity: 2 },
    ]);

    await expect(guard()).resolves.toBeUndefined();
  });

  it("charges the units the booking already holds by name", async () => {
    expect.assertions(2);
    // Three free units, two of them already on this booking by name, two more
    // still owed by model. Four units for a pool of three.
    stagePool({ total: 3 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 2, fulfilledQuantity: 0 },
    ]);
    stageHeldUnits(["asset-1", "asset-2"]);

    const error = await guard().catch((cause) => cause);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.message).toContain(
      "This booking also holds 2 units of it by name."
    );
  });

  it("counts a unit once when another booking names it in the same window", async () => {
    expect.assertions(1);
    // Two units. Another booking names the first until partway through the
    // window; this booking names the same unit (the two hold it back to back
    // and the window has grown over the neighbour) and is owed one more. The
    // shared unit and the owed one are the whole demand: two of two.
    stagePool({ total: 2 });
    stageOtherBookings([
      {
        id: "booking-before",
        name: "Booking before",
        from: new Date(from.getTime() - 60 * 60 * 1000),
        to: new Date(from.getTime() + 60 * 60 * 1000),
        bookingAssets: [
          { assetId: "asset-shared", asset: { assetModelId: MODEL_ID } },
        ],
      },
    ]);
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
    ]);
    stageHeldUnits(["asset-shared"]);

    await expect(guard()).resolves.toBeUndefined();
  });

  it("still refuses when a shared unit leaves too few for the units owed", async () => {
    expect.assertions(1);
    // Same shared unit, but two more are owed: three units for a pool of two.
    stagePool({ total: 2 });
    stageOtherBookings([
      {
        id: "booking-before",
        name: "Booking before",
        from: new Date(from.getTime() - 60 * 60 * 1000),
        to: new Date(from.getTime() + 60 * 60 * 1000),
        bookingAssets: [
          { assetId: "asset-shared", asset: { assetModelId: MODEL_ID } },
        ],
      },
    ]);
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 2, fulfilledQuantity: 0 },
    ]);
    stageHeldUnits(["asset-shared"]);

    await expect(guard()).rejects.toBeInstanceOf(ShelfError);
  });

  it("does not charge a named unit that a custodian holds", async () => {
    expect.assertions(1);
    // Three units, one in custody: two are promisable. The booking holds the
    // in-custody unit by name, which the pool already deducted, so charging it
    // again would refuse a booking that takes only the two free units.
    stagePool({ total: 3, inCustody: 1 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 2, fulfilledQuantity: 0 },
    ]);
    stageHeldUnits(["asset-held"], { inCustodyIds: ["asset-held"] });

    await expect(guard()).resolves.toBeUndefined();
  });

  it("refuses a model that is not in the caller's workspace", async () => {
    expect.assertions(2);
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (db.$queryRaw as any).mockResolvedValue([]);

    await expect(guard()).rejects.toMatchObject({ status: 404 });
    expect(db.asset.groupBy).not.toHaveBeenCalled();
  });

  it("names every model that does not fit in one refusal", async () => {
    expect.assertions(3);
    stagePool({ total: 1, namedElsewhere: 1 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
      { assetModelId: OTHER_MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
    ]);

    const error = await guard().catch((cause) => cause);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.message).toContain('"Dell Latitude 5550"');
    expect(error.message).toContain('"Arterial Puncture Simulator"');
  });

  it("does not name other bookings to a user who may not see them", async () => {
    expect.assertions(3);
    // Three units, two owed by model to another booking: one is free, and
    // this booking still owes two.
    stagePool({ total: 3, requestedElsewhere: 2 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 2, fulfilledQuantity: 0 },
    ]);

    const error = await guard({ revealOtherBookings: false }).catch(
      (cause) => cause
    );

    expect(error).toMatchObject({ status: 400 });
    expect(error.message).not.toContain(OTHER_BOOKING.name);
    expect(error.message).toContain(
      "only 1 of 3 are free: 2 units reserved by model for other bookings."
    );
  });

  it("names other bookings to a user who may see them", async () => {
    expect.assertions(1);
    stagePool({ total: 3, requestedElsewhere: 2 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 2, fulfilledQuantity: 0 },
    ]);

    const error = await guard({ revealOtherBookings: true }).catch(
      (cause) => cause
    );

    expect(error.message).toContain(
      `only 1 of 3 are free: 2 units reserved by model for "${OTHER_BOOKING.name}".`
    );
  });

  it("keeps other bookings' ids out of the error payload", async () => {
    expect.assertions(3);
    // The HTTP layer serialises `additionalData` for any role, so even a user
    // allowed to read the names never receives other bookings' ids.
    stagePool({ total: 3, requestedElsewhere: 2 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 2, fulfilledQuantity: 0 },
    ]);

    const error = await guard({ revealOtherBookings: true }).catch(
      (cause) => cause
    );

    const shortfall = error.additionalData.shortfalls[0];
    expect(JSON.stringify(error.additionalData)).not.toContain(
      OTHER_BOOKING.id
    );
    expect(shortfall.availability.peak).toBeUndefined();
    expect(shortfall.availability.peakAt).toEqual(from);
  });

  it("names the peak day in the request's locale and time zone", async () => {
    expect.assertions(2);
    // The window opens at 22:00 UTC on 1 May, inside the other booking's
    // claim, so the pool peaks then: already 2 May in Auckland (UTC+12).
    stagePool({ total: 1, namedElsewhere: 1 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
    ]);

    const error = await guard({
      window: {
        from: new Date("2026-05-01T22:00:00Z"),
        to: new Date("2026-05-05T18:00:00Z"),
      },
      hints: { locale: "en-GB", timeZone: "Pacific/Auckland" },
    }).catch((cause) => cause);

    expect(error.message).toContain("but on 2 May 2026 only 0 of 1 is free");
    expect(error.message).not.toContain("1 May");
  });

  it("falls back to the UTC day when the hinted time zone is invalid", async () => {
    expect.assertions(2);
    stagePool({ total: 1, namedElsewhere: 1 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
    ]);

    const error = await guard({
      hints: { locale: "en-GB", timeZone: "Not/AZone" },
    }).catch((cause) => cause);

    expect(error).toMatchObject({ status: 400, shouldBeCaptured: false });
    expect(error.message).toContain("but on May 1, 2026 only 0 of 1 is free");
  });

  it("names the peak day in the acting user's own date preference", async () => {
    expect.assertions(1);
    stagePool({ total: 1, namedElsewhere: 1 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
    ]);
    // @ts-expect-error mocked
    db.user.findFirst.mockResolvedValueOnce({
      dateFormat: "DD_MM_YYYY",
      timeFormat: "H24",
      weekStart: "MONDAY",
      timeZone: "UTC",
    });

    const error = await guard({ userId: USER_ID }).catch((cause) => cause);

    expect(error.message).toContain("but on 01/05/2026 only 0 of 1 is free");
  });

  it("falls back to the default day format when the user's preferences cannot be read", async () => {
    expect.assertions(2);
    stagePool({ total: 1, namedElsewhere: 1 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
    ]);
    // @ts-expect-error mocked
    db.user.findFirst.mockRejectedValueOnce(new Error("connection lost"));

    const error = await guard({ userId: USER_ID }).catch((cause) => cause);

    expect(error).toMatchObject({ status: 400, shouldBeCaptured: false });
    expect(error.message).toContain("but on May 1, 2026 only 0 of 1 is free");
  });

  it("reads no date preferences when the reservation fits", async () => {
    expect.assertions(2);
    stagePool({ total: 3 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
    ]);

    await expect(guard({ userId: USER_ID })).resolves.toBeUndefined();
    expect(db.user.findFirst).not.toHaveBeenCalled();
  });

  it("does not pretend an over-committed pool's deductions add up to its size", async () => {
    expect.assertions(1);
    // Two units: one in custody, two named elsewhere. Three units are claimed
    // against a pool of two.
    stagePool({ total: 2, inCustody: 1, namedElsewhere: 2 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
    ]);

    const error = await guard().catch((cause) => cause);

    expect(error.message).toContain(
      "but on May 1, 2026 none are free: 3 units are claimed against a pool of 2 (1 unit in custody, 2 units on other bookings)."
    );
  });

  it("completes the refusal with the caller's own verb", async () => {
    expect.assertions(1);
    stagePool({ total: 1, namedElsewhere: 1 });
    stageOwnRequests([
      { assetModelId: MODEL_ID, quantity: 1, fulfilledQuantity: 0 },
    ]);

    const error = await guard({ action: "check out booking" }).catch(
      (cause) => cause
    );

    expect(error.message).toContain("Cannot check out booking.");
  });

  it("locks and measures any number of models in a fixed number of statements", async () => {
    expect.assertions(7);
    stagePool({ total: 5 });
    stageOwnRequests([
      { assetModelId: "model-c", quantity: 1, fulfilledQuantity: 0 },
      { assetModelId: "model-a", quantity: 1, fulfilledQuantity: 0 },
      { assetModelId: "model-b", quantity: 1, fulfilledQuantity: 0 },
    ]);

    await expect(guard()).resolves.toBeUndefined();

    // Call counts are the invariant here: the guard runs inside an
    // interactive transaction, where every statement is a sequential round
    // trip, so the count must not grow with the number of models.
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(lockedModelIds()).toEqual(["model-a", "model-b", "model-c"]);
    expect(db.asset.groupBy).toHaveBeenCalledTimes(1);
    expect(db.custody.findMany).toHaveBeenCalledTimes(1);
    expect(db.booking.findMany).toHaveBeenCalledTimes(1);
    // The units the booking holds by name, read once for every model.
    expect(db.asset.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("getAssetModelAvailabilities", () => {
  /**
   * A pool client distinct from the mocked global `db`, staged with rows.
   *
   * why: the rows ARE the subject of these tests. A separate client keeps
   * each delegate's rows explicit per test, and makes "which models the rows
   * were summed into" checkable.
   */
  function poolClient({
    totals = [],
    custody = [],
    booked = [],
    requests = [],
  }: {
    totals?: Array<{ assetModelId: string; units: number }>;
    custody?: Array<{ assetModelId: string; quantity: number }>;
    booked?: Array<{ assetModelId: string; quantity: number }>;
    requests?: Array<{
      assetModelId: string;
      quantity: number;
      fulfilledQuantity: number;
    }>;
  }) {
    const asRows = (rows: Array<{ assetModelId: string; quantity: number }>) =>
      rows.map(({ assetModelId, quantity }) => ({
        quantity,
        asset: { assetModelId },
      }));
    // Everything other bookings hold sits on one other booking spanning the
    // window, so sums per model are the peak as well.
    const otherBooking =
      booked.length > 0 || requests.length > 0
        ? [
            {
              ...OTHER_BOOKING,
              bookingAssets: booked.map(({ assetModelId }, i) => ({
                assetId: `unit-${i + 1}`,
                asset: { assetModelId },
              })),
              modelRequests: requests,
            },
          ]
        : [];
    return {
      asset: {
        groupBy: vitest.fn().mockResolvedValue(
          totals.map(({ assetModelId, units }) => ({
            assetModelId,
            _count: { _all: units },
          }))
        ),
      },
      custody: { findMany: vitest.fn().mockResolvedValue(asRows(custody)) },
      booking: { findMany: vitest.fn().mockResolvedValue(otherBooking) },
    };
  }

  function measure(client: ReturnType<typeof poolClient>, ids: string[]) {
    return getAssetModelAvailabilities({
      assetModelIds: ids,
      organizationId: ORG_ID,
      bookingId: BOOKING_ID,
      from,
      to,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      db: client as any,
    });
  }

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("gives a model with no rows a zero pool", async () => {
    expect.assertions(1);
    const client = poolClient({
      totals: [{ assetModelId: "model-a", units: 4 }],
    });

    const availabilities = await measure(client, ["model-a", "model-b"]);

    expect(availabilities.get("model-b")).toEqual({
      total: 0,
      inCustody: 0,
      reservedConcrete: 0,
      reservedViaRequest: 0,
      reserved: 0,
      available: 0,
      peak: { at: null, requestedBy: [] },
      notReturned: { count: 0, bookings: [] },
    });
  });

  it("sums custody, booked and requested units into the model they belong to", async () => {
    expect.assertions(2);
    const client = poolClient({
      totals: [
        { assetModelId: "model-a", units: 10 },
        { assetModelId: "model-b", units: 6 },
      ],
      custody: [
        { assetModelId: "model-a", quantity: 1 },
        { assetModelId: "model-b", quantity: 1 },
        { assetModelId: "model-a", quantity: 1 },
      ],
      booked: [
        { assetModelId: "model-b", quantity: 1 },
        { assetModelId: "model-a", quantity: 1 },
        { assetModelId: "model-b", quantity: 1 },
        { assetModelId: "model-b", quantity: 1 },
      ],
      requests: [
        { assetModelId: "model-a", quantity: 5, fulfilledQuantity: 2 },
      ],
    });

    const availabilities = await measure(client, ["model-a", "model-b"]);

    // 10 total - 2 custody - 1 booked - (5 - 2) still owed = 4
    expect(availabilities.get("model-a")).toEqual({
      total: 10,
      inCustody: 2,
      reservedConcrete: 1,
      reservedViaRequest: 3,
      reserved: 4,
      available: 4,
      peak: {
        at: from,
        requestedBy: [
          { id: OTHER_BOOKING.id, name: OTHER_BOOKING.name, outstanding: 3 },
        ],
      },
      notReturned: { count: 0, bookings: [] },
    });
    // 6 total - 1 custody - 3 booked = 2
    expect(availabilities.get("model-b")).toEqual({
      total: 6,
      inCustody: 1,
      reservedConcrete: 3,
      reservedViaRequest: 0,
      reserved: 3,
      available: 2,
      peak: { at: from, requestedBy: [] },
      notReturned: { count: 0, bookings: [] },
    });
  });

  it("reads every model in three statements, with this booking excluded", async () => {
    expect.assertions(5);
    const client = poolClient({});

    await measure(client, ["model-a", "model-b", "model-c", "model-a"]);

    // One statement per pool read whatever the number of models: inside an
    // interactive transaction each statement is a sequential round trip.
    expect(client.asset.groupBy).toHaveBeenCalledTimes(1);
    expect(client.custody.findMany).toHaveBeenCalledTimes(1);
    expect(client.booking.findMany).toHaveBeenCalledTimes(1);
    expect(client.asset.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          assetModelId: { in: ["model-a", "model-b", "model-c"] },
          archivedAt: null,
        }),
      })
    );
    expect(client.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { not: BOOKING_ID } }),
      })
    );
  });

  it("reads nothing when no model is asked for", async () => {
    expect.assertions(2);
    const client = poolClient({});

    const availabilities = await measure(client, []);

    expect(availabilities.size).toBe(0);
    expect(client.asset.groupBy).not.toHaveBeenCalled();
  });
});

describe("lockAssetModelsForReservation", () => {
  /**
   * why: the lock is raw SQL, so the stub stands in for the transaction and
   * answers with the rows the statement would find.
   */
  function lockTx(rows: Array<{ id: string }>) {
    return { $queryRaw: vitest.fn().mockResolvedValue(rows) };
  }

  it("locks every model in one workspace-scoped statement, deduplicated and in id order", async () => {
    expect.assertions(4);
    const tx = lockTx([{ id: "model-a" }, { id: "model-b" }]);

    await lockAssetModelsForReservation(
      tx,
      ["model-b", "model-a", "model-b"],
      ORG_ID
    );

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ids, organizationId] = tx.$queryRaw.mock.calls[0];
    expect((strings as TemplateStringsArray).join("?")).toContain(
      'ORDER BY id COLLATE "C"'
    );
    expect(joinedValues(ids)).toEqual(["model-a", "model-b"]);
    expect(organizationId).toBe(ORG_ID);
  });

  it("refuses with a 404 when any model is not in the caller's workspace", async () => {
    expect.assertions(1);
    // The org-scoped statement finds only one of the two models.
    const tx = lockTx([{ id: "model-a" }]);

    await expect(
      lockAssetModelsForReservation(tx, ["model-a", "model-foreign"], ORG_ID)
    ).rejects.toMatchObject({ status: 404 });
  });

  it("issues no statement when there is nothing to lock", async () => {
    expect.assertions(1);
    const tx = lockTx([]);

    await lockAssetModelsForReservation(tx, [], ORG_ID);

    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
});

describe("lockExistingAssetModelsForReservation", () => {
  it("takes FOR UPDATE in id order and returns the models found, without refusing", async () => {
    expect.assertions(3);
    // why: the lock is raw SQL; model-gone was deleted after the caller read it.
    const tx = {
      $queryRaw: vitest.fn().mockResolvedValue([{ id: "model-a" }]),
    };

    const locked = await lockExistingAssetModelsForReservation(
      tx,
      ["model-gone", "model-a"],
      ORG_ID
    );

    const [strings, ids] = tx.$queryRaw.mock.calls[0];
    expect((strings as TemplateStringsArray).join("?")).toMatch(
      /ORDER BY id COLLATE "C"\s+FOR UPDATE/
    );
    expect(joinedValues(ids)).toEqual(["model-a", "model-gone"]);
    expect([...locked]).toEqual(["model-a"]);
  });
});

describe("lockAssetModelPoolsForShrink", () => {
  /**
   * why: the lock is raw SQL, so the stub stands in for the transaction and
   * answers with the rows the statement would find.
   */
  function lockTx(rows: Array<{ id: string }>) {
    return { $queryRaw: vitest.fn().mockResolvedValue(rows) };
  }

  it("takes FOR NO KEY UPDATE on every model in one workspace-scoped statement, in id order", async () => {
    expect.assertions(5);
    const tx = lockTx([{ id: "model-a" }, { id: "model-b" }]);

    const locked = await lockAssetModelPoolsForShrink(
      tx,
      ["model-b", "model-a", "model-b"],
      ORG_ID
    );

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ids, organizationId] = tx.$queryRaw.mock.calls[0];
    const sql = (strings as TemplateStringsArray).join("?");
    // A row pointing at the model takes a key-share lock, which FOR UPDATE
    // would block and FOR NO KEY UPDATE does not.
    expect(sql).toMatch(/ORDER BY id COLLATE "C"\s+FOR NO KEY UPDATE/);
    expect(joinedValues(ids)).toEqual(["model-a", "model-b"]);
    expect(organizationId).toBe(ORG_ID);
    expect([...locked].sort()).toEqual(["model-a", "model-b"]);
  });

  it("returns only the models that still exist, without refusing", async () => {
    expect.assertions(1);
    // model-gone was deleted after the caller read it.
    const tx = lockTx([{ id: "model-a" }]);

    const locked = await lockAssetModelPoolsForShrink(
      tx,
      ["model-a", "model-gone"],
      ORG_ID
    );

    expect([...locked]).toEqual(["model-a"]);
  });

  it("issues no statement when there is nothing to lock", async () => {
    expect.assertions(2);
    const tx = lockTx([]);

    const locked = await lockAssetModelPoolsForShrink(tx, [], ORG_ID);

    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(locked.size).toBe(0);
  });
});
