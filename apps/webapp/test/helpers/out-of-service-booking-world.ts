/**
 * A fake database holding one booking, for the out-of-service booking tables.
 *
 * Built on the recording client (`@helpers/recording-db`): every delegate is a
 * proxy, every call is logged, and reads answer from a small `World` (one
 * booking, its slices, the assets and one kit). The reads the out-of-service
 * guards make are answered by their `where` (ids, archived, out of service,
 * "already sent out on this booking"), so a refusal comes from the guard's own
 * predicate shape rather than from a canned answer.
 *
 * Three things the plain recording client does not model, added here:
 * - the booking row lock (`SELECT status FROM "Booking" ... FOR UPDATE`)
 *   answers the world's status and window, so the services get past it;
 * - slices created through the booking (`bookingAssets: { create }`) join
 *   the world, so a later transaction of the same flow reads them;
 * - a transaction that throws rolls back: the writes its client logged are
 *   moved to `rolledBack`, as the database would discard them, and the world
 *   is put back as it was. "Nothing written" then means nothing committed,
 *   and `rolledBack` says whether a refusal came before the transaction's
 *   first write or after it.
 *
 * Each transaction's callback gets a client of its own, and every call it
 * makes carries the transaction's id, so {@link transactionOf} says which
 * transaction a call ran in. A call through the root client carries none,
 * even while a transaction is open.
 *
 * @see {@link file://./recording-db.ts}
 * @see {@link file://./../routes-tests/out-of-service-booking-starts.test.ts}
 * @see {@link file://./../routes-tests/out-of-service-booking-ends.test.ts}
 */
import { AssetStatus, AssetType, BookingStatus } from "@prisma/client";
import type { DbCall, RecordingDbState } from "./recording-db";
import { createRecordingDb, idsOf, rawText, writesIn } from "./recording-db";

export const ORG = "org-1";
export const USER = "user-1";
export const BOOKING_ID = "booking-1";
export const BOOKING_NAME = "Shoot";
export const KIT = { id: "kit-camera", name: "Camera Kit" };

/** One asset in the world. Individually tracked, in the caller's workspace. */
export type WorldAsset = {
  id: string;
  title: string;
  outOfService?: boolean;
  archived?: boolean;
  /** A member of {@link KIT}. */
  inKit?: boolean;
  assetModelId?: string | null;
};

/** One slice of the booking. */
export type WorldSlice = {
  assetId: string;
  /** Booked through {@link KIT} (a kit-driven slice) instead of on its own. */
  viaKit?: boolean;
  /** The booking has sent this slice out. */
  checkedOut?: boolean;
  /** The slice came back. */
  checkedIn?: boolean;
};

/** What a row puts in the fake database. */
export type World = {
  status: BookingStatus;
  assets: WorldAsset[];
  slices: WorldSlice[];
  /**
   * The workspace asks for approval and nobody has approved this booking: a
   * reservation that is still a request.
   */
  pendingApproval?: boolean;
  /** Who created the booking; the member every row acts as unless set. */
  creatorId?: string;
  /** Who holds the booking (the user custody link); the acting member unless set. */
  custodianUserId?: string;
};

/** The fake's state: the log, the world, and the writes a rollback dropped. */
export type BookingWorldState = RecordingDbState & {
  world: World;
  rolledBack: DbCall[];
};

/** When the fake's out-of-service assets were taken out. */
const TAKEN_OUT_AT = new Date("2026-01-05T09:00:00.000Z");
const SENT_OUT_AT = new Date("2026-01-10T09:00:00.000Z");
const CAME_BACK_AT = new Date("2026-01-11T09:00:00.000Z");

/**
 * The booking's window. A draft starts tomorrow, because a reservation must
 * start in the future. Any other booking started yesterday, so neither the
 * early check-out nor the expired-reservation question comes up.
 *
 * @param status - The booking's status
 */
export function bookingWindow(status: BookingStatus = BookingStatus.RESERVED) {
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const start = status === BookingStatus.DRAFT ? now + day : now - day;
  return { from: new Date(start), to: new Date(now + 7 * day) };
}

/**
 * One window per fake and status: every read of the booking row and the
 * booking row lock answer the same instants, as one stored row would. A
 * window computed per read would differ by milliseconds between the read
 * before a transaction and the lock inside it. Keyed by the fake's state,
 * not its world, because a flow that creates slices replaces the world.
 */
const windowsByFake = new WeakMap<
  object,
  Map<BookingStatus, { from: Date; to: Date }>
>();

/**
 * The booking's window as the fake stores it, fixed the first time the
 * booking is read in a status.
 *
 * @param fakeState - The fake's state
 * @param status - The booking's status
 */
function storedBookingWindow(fakeState: object, status: BookingStatus) {
  let windows = windowsByFake.get(fakeState);
  if (!windows) {
    windows = new Map();
    windowsByFake.set(fakeState, windows);
  }
  let window = windows.get(status);
  if (!window) {
    window = bookingWindow(status);
    windows.set(status, window);
  }
  return window;
}

/** The `AssetKit` id of a kit member. */
export const assetKitId = (assetId: string) => `ak-${assetId}`;
/** The `BookingAsset` id of an asset's slice. */
export const sliceId = (assetId: string) => `slice-${assetId}`;

/** A Prisma filter on a nullable column, as the guards write it. */
export type NullableFilter = null | { not: null } | undefined;

/** Whether a nullable column matches `null` / `{ not: null }` / "any". */
export function matchesNullable(
  value: unknown,
  filter: NullableFilter
): boolean {
  if (filter === undefined) return true;
  return filter === null ? value === null : value !== null;
}

/**
 * Builds the world's readers.
 *
 * @param state - The fake's state; `state.world` is read on every call
 * @returns `read` and `write` for the recording client
 */
function worldReaders(state: BookingWorldState) {
  const world = () => state.world;
  const sliceOf = (assetId: string) =>
    world().slices.find((slice) => slice.assetId === assetId);

  const assetRow = (asset: WorldAsset) => {
    const slice = sliceOf(asset.id);
    const out = Boolean(slice?.checkedOut && !slice.checkedIn);
    return {
      id: asset.id,
      title: asset.title,
      type: AssetType.INDIVIDUAL,
      status: out ? AssetStatus.CHECKED_OUT : AssetStatus.AVAILABLE,
      organizationId: ORG,
      archivedAt: asset.archived ? TAKEN_OUT_AT : null,
      outOfServiceAt: asset.outOfService ? TAKEN_OUT_AT : null,
      outOfServiceReason: asset.outOfService ? "Cracked housing" : null,
      outOfServiceUntil: null,
      availableToBook: true,
      assetModelId: asset.assetModelId ?? null,
      unitOfMeasure: null,
      quantity: null,
      valuation: null,
      consumptionType: null,
      category: null,
      mainImage: null,
      thumbnailImage: null,
      mainImageExpiration: null,
      assetModel: null,
      assetKits: asset.inKit
        ? [{ id: assetKitId(asset.id), kitId: KIT.id, quantity: 1, kit: KIT }]
        : [],
      // Other bookings' slices, custody and placements: none in this world.
      bookingAssets: [],
      custody: [],
      assetLocations: [],
      qrCodes: [],
      barcodes: [],
      tags: [],
    };
  };

  const sliceRow = (slice: WorldSlice) => {
    const asset = world().assets.find((a) => a.id === slice.assetId)!;
    return {
      id: sliceId(slice.assetId),
      bookingId: BOOKING_ID,
      assetId: slice.assetId,
      quantity: 1,
      assetKitId: slice.viaKit ? assetKitId(slice.assetId) : null,
      sourceKitId: slice.viaKit ? KIT.id : null,
      checkedOutAt: slice.checkedOut ? SENT_OUT_AT : null,
      checkedOutById: slice.checkedOut ? USER : null,
      checkedInAt: slice.checkedIn ? CAME_BACK_AT : null,
      checkedInById: slice.checkedIn ? USER : null,
      checkedOutQuantity: slice.checkedOut ? 1 : 0,
      sourceLocationId: null,
      bookingModelRequestId: null,
      asset: assetRow(asset),
      booking: { id: BOOKING_ID, status: world().status, name: BOOKING_NAME },
    };
  };

  const person = {
    id: USER,
    email: "ada@example.com",
    firstName: "Ada",
    lastName: "Lovelace",
    displayName: null,
    profilePicture: null,
  };

  const bookingRow = () => ({
    id: BOOKING_ID,
    name: BOOKING_NAME,
    description: null,
    status: world().status,
    organizationId: ORG,
    creatorId: world().creatorId ?? USER,
    custodianUserId: world().custodianUserId ?? USER,
    custodianTeamMemberId: "tm-1",
    ...storedBookingWindow(state, world().status),
    originalFrom: storedBookingWindow(state, world().status).from,
    originalTo: storedBookingWindow(state, world().status).to,
    approvedAt: world().pendingApproval ? null : TAKEN_OUT_AT,
    approvedById: world().pendingApproval ? null : USER,
    activeSchedulerReference: null,
    archivedWithoutCheckin: false,
    autoArchivedAt: null,
    createdAt: TAKEN_OUT_AT,
    updatedAt: TAKEN_OUT_AT,
    creator: person,
    custodianUser: person,
    custodianTeamMember: { id: "tm-1", name: "Ada Lovelace", user: person },
    organization: {
      id: ORG,
      name: "Workshop",
      owner: person,
      customEmailFooter: null,
      imageId: null,
    },
    tags: [],
    modelRequests: [],
    notificationRecipients: [],
    partialCheckins: [],
    partialCheckouts: [],
    bookingAssets: world().slices.map(sliceRow),
    _count: { bookingAssets: world().slices.length },
  });

  type AssetWhere = {
    id?: unknown;
    archivedAt?: NullableFilter;
    outOfServiceAt?: NullableFilter;
    /** "Is a member of some kit". */
    assetKits?: { some?: unknown };
    bookingAssets?: {
      some?: { bookingId?: string };
      none?: { bookingId?: string; checkedOutAt?: NullableFilter };
    };
  };

  const assetMatches = (asset: WorldAsset, where: AssetWhere = {}) => {
    const ids = idsOf(where.id);
    if (ids && !ids.includes(asset.id)) return false;
    if (!matchesNullable(asset.archived ? 1 : null, where.archivedAt)) {
      return false;
    }
    if (!matchesNullable(asset.outOfService ? 1 : null, where.outOfServiceAt)) {
      return false;
    }
    if (where.assetKits?.some && !asset.inKit) return false;
    // A relation filter on slices is answered for the booking it names: every
    // slice in this world is on BOOKING_ID, so a filter naming another booking
    // matches none of them.
    const slice = sliceOf(asset.id);
    const onNamedBooking = (filter: { bookingId?: string }) =>
      filter.bookingId === undefined || filter.bookingId === BOOKING_ID;
    const some = where.bookingAssets?.some;
    if (some && !(slice && onNamedBooking(some))) return false;
    // "No slice of this booking has sent it out": the kit guard's exception.
    const none = where.bookingAssets?.none;
    if (
      none &&
      slice &&
      onNamedBooking(none) &&
      matchesNullable(slice.checkedOut ? 1 : null, none.checkedOutAt)
    ) {
      return false;
    }
    return true;
  };

  type SliceWhere = {
    OR?: SliceWhere[];
    bookingId?: string | { in?: string[]; notIn?: string[] };
    id?: unknown;
    assetId?: unknown;
    checkedOutAt?: NullableFilter;
    checkedInAt?: NullableFilter;
    assetKitId?: null | { not?: null; in?: string[] };
    asset?: AssetWhere & { type?: AssetType; availableToBook?: boolean };
  };

  const sliceMatches = (slice: WorldSlice, where: SliceWhere = {}): boolean => {
    if (where.OR && !where.OR.some((branch) => sliceMatches(slice, branch))) {
      return false;
    }
    const booking = where.bookingId;
    if (typeof booking === "string" && booking !== BOOKING_ID) return false;
    if (typeof booking === "object") {
      // Another booking's slices: this world holds one booking.
      if (booking.notIn?.includes(BOOKING_ID)) return false;
      if (booking.in && !booking.in.includes(BOOKING_ID)) return false;
    }
    const ids = idsOf(where.id);
    if (ids && !ids.includes(sliceId(slice.assetId))) return false;
    const assetIds = idsOf(where.assetId);
    if (assetIds && !assetIds.includes(slice.assetId)) return false;
    // "A slice the caller did not read".
    const notIn = (where.id as { notIn?: string[] } | undefined)?.notIn;
    if (notIn?.includes(sliceId(slice.assetId))) return false;
    if (
      !matchesNullable(slice.checkedOut ? 1 : null, where.checkedOutAt) ||
      !matchesNullable(slice.checkedIn ? 1 : null, where.checkedInAt)
    ) {
      return false;
    }
    if (where.assetKitId !== undefined) {
      const kitRow = slice.viaKit ? assetKitId(slice.assetId) : null;
      if (where.assetKitId === null && kitRow !== null) return false;
      if (where.assetKitId && "not" in where.assetKitId && kitRow === null) {
        return false;
      }
      if (where.assetKitId?.in && !where.assetKitId.in.includes(kitRow ?? "")) {
        return false;
      }
    }
    if (where.asset) {
      const asset = world().assets.find((a) => a.id === slice.assetId)!;
      if (where.asset.type === AssetType.QUANTITY_TRACKED) return false;
      if (where.asset.availableToBook === false) return false;
      if (!assetMatches(asset, where.asset)) return false;
    }
    return true;
  };

  /** The kit's members that are not archived, as kit reads see them. */
  const activeMembers = () =>
    world().assets.filter((asset) => asset.inKit && !asset.archived);

  type KitWhere = {
    id?: unknown;
    OR?: unknown;
    custody?: unknown;
    assetKits?: { none?: unknown; some?: { asset?: AssetWhere } };
  };

  const kitsFor = (where: KitWhere = {}) => {
    const ids = idsOf(where.id);
    if (ids && !ids.includes(KIT.id)) return [];
    // Holder checks: the kit is in nobody's custody and out on no booking.
    if (where.custody || where.OR) return [];
    // The no-active-member check: the kit has one whenever it has members.
    if (where.assetKits?.none) return [];
    const memberWhere = where.assetKits?.some?.asset;
    if (memberWhere) {
      const members = activeMembers().filter((asset) =>
        assetMatches(asset, memberWhere)
      );
      return members.length === 0
        ? []
        : [
            {
              ...KIT,
              assetKits: members.map((asset) => ({
                asset: { id: asset.id, title: asset.title },
              })),
            },
          ];
    }
    return activeMembers().length > 0
      ? [
          {
            ...KIT,
            status: "AVAILABLE",
            assetKits: activeMembers().map((asset) => ({
              id: assetKitId(asset.id),
              assetId: asset.id,
              quantity: 1,
              asset: assetRow(asset),
            })),
          },
        ]
      : [];
  };

  const membershipsFor = (where: Record<string, unknown> = {}) => {
    const kitIds = idsOf(where.kitId);
    if (kitIds && !kitIds.includes(KIT.id)) return [];
    const ids = idsOf(where.id);
    const assetIds = idsOf(where.assetId);
    return activeMembers()
      .filter((asset) => !ids || ids.includes(assetKitId(asset.id)))
      .filter((asset) => !assetIds || assetIds.includes(asset.id))
      .map((asset) => ({
        id: assetKitId(asset.id),
        assetId: asset.id,
        kitId: KIT.id,
        quantity: 1,
        organizationId: ORG,
        asset: assetRow(asset),
        kit: KIT,
      }));
  };

  const read = (model: string, method: string, args: unknown): unknown => {
    const where = ((args ?? {}) as { where?: Record<string, unknown> }).where;

    switch (`${model}.${method}`) {
      case "booking.findMany": {
        // A read that leaves this booking out asks about other bookings, and
        // this world holds one.
        const id = where?.id as { not?: string; notIn?: string[] } | undefined;
        const others =
          id?.not === BOOKING_ID || id?.notIn?.includes(BOOKING_ID);
        return others ? [] : [bookingRow()];
      }
      case "booking.findUniqueOrThrow":
      case "booking.findFirstOrThrow":
      case "booking.findUnique":
      case "booking.findFirst":
        return bookingRow();
      case "booking.count":
        return 1;
      case "bookingAsset.findMany":
        return world()
          .slices.filter((slice) => sliceMatches(slice, where as SliceWhere))
          .map(sliceRow);
      case "bookingAsset.findFirst":
        return (
          world()
            .slices.filter((slice) => sliceMatches(slice, where as SliceWhere))
            .map(sliceRow)[0] ?? null
        );
      case "bookingAsset.count":
        return world().slices.filter((slice) =>
          sliceMatches(slice, where as SliceWhere)
        ).length;
      case "asset.findMany":
        return world()
          .assets.filter((asset) => assetMatches(asset, where as AssetWhere))
          .map(assetRow);
      case "asset.count":
        return world().assets.filter((asset) =>
          assetMatches(asset, where as AssetWhere)
        ).length;
      case "asset.findFirst":
      case "asset.findUnique":
      case "asset.findUniqueOrThrow":
        return (
          world()
            .assets.filter((asset) => assetMatches(asset, where as AssetWhere))
            .map(assetRow)[0] ?? null
        );
      case "kit.findMany":
        return kitsFor(where as KitWhere);
      case "assetKit.findMany":
        return membershipsFor(where);
      case "user.findUniqueOrThrow":
      case "user.findFirstOrThrow":
      case "user.findUnique":
      case "user.findFirst":
        return person;
      case "userOrganization.findFirst":
      case "userOrganization.findUnique":
        return { id: "uo-1", userId: USER, roles: ["ADMIN"] };
      case "teamMember.findFirst":
      case "teamMember.findFirstOrThrow":
      case "teamMember.findUnique":
      case "teamMember.findUniqueOrThrow":
        return { id: "tm-1", name: "Ada Lovelace", userId: USER, user: person };
      case "bookingSettings.findUnique":
        // Approval is asked for only in a world with a pending request.
        return {
          autoArchiveBookings: true,
          autoArchiveDays: 2,
          requireApprovalForBase: Boolean(world().pendingApproval),
          requireApprovalForSelfService: Boolean(world().pendingApproval),
        };
      case "organization.findUnique":
      case "organization.findUniqueOrThrow":
      case "organization.findFirst":
        return bookingRow().organization;
      default:
        if (method === "count") return 0;
        if (method === "findMany" || method === "groupBy") return [];
        if (method === "aggregate") return { _sum: {}, _count: {} };
        return null;
    }
  };

  /**
   * The world after a booking write: the slices it created through the
   * booking are on it, or the same world when it created none.
   *
   * @param before - The world the write runs against
   * @param args - The booking write's arguments
   */
  const withSlicesCreatedBy = (before: World, args: unknown): World => {
    const { where, data } = (args ?? {}) as {
      where?: { id?: unknown };
      data?: { bookingAssets?: { create?: unknown } };
    };
    const created = data?.bookingAssets?.create;
    if (!Array.isArray(created) || where?.id !== BOOKING_ID) return before;
    return {
      ...before,
      slices: [
        ...before.slices,
        ...(created as { assetId: string; assetKitId: string | null }[]).map(
          (row) => ({
            assetId: row.assetId,
            viaKit: row.assetKitId !== null,
          })
        ),
      ],
    };
  };

  const write = (model: string, method: string, args: unknown): unknown => {
    const { where, data } = (args ?? {}) as {
      where?: { id?: unknown };
      data?: Record<string, unknown> | unknown[];
    };
    if (method.endsWith("Many")) {
      // A conditional update matches every row it names: no asset here is
      // held elsewhere.
      const named = idsOf(where?.id)?.length;
      return { count: named ?? (Array.isArray(data) ? data.length : 1) };
    }
    if (model === "booking") {
      // Slices created through the booking (the scan-to-add path) are on it
      // for every later read, unless their transaction rolls back.
      state.world = withSlicesCreatedBy(world(), args);
      return {
        ...bookingRow(),
        ...(method === "create" ? { id: "booking-new" } : {}),
        ...(data && !Array.isArray(data) && typeof data.status === "string"
          ? { status: data.status }
          : {}),
      };
    }
    return { id: `${model}-new` };
  };

  return { read, write, withSlicesCreatedBy };
}

/**
 * Builds the fake client for one hoisted state. The state's `read` and
 * `write` are replaced with the world's.
 *
 * Each interactive transaction hands its callback a client of its own, as
 * Prisma does, and every call through it carries the transaction's id
 * (`DbCall.txId`, see {@link transactionOf}). A call through the root client
 * while a transaction is open carries none: in the database it runs on
 * another connection, outside the transaction's locks, and a rollback does
 * not undo it.
 *
 * @param state - Hoisted state the test mutates: set `state.world` per test
 * @returns An object to hand out as `db`
 */
export function createBookingWorldDb(state: BookingWorldState): object {
  const { read, write, withSlicesCreatedBy } = worldReaders(state);
  state.read = read;
  state.write = write;
  let transactionsOpened = 0;

  /** The root client (no `txId`) or one transaction's client. */
  const clientFor = (txId?: number): object => {
    const recording = createRecordingDb(state, txId) as Record<
      string | symbol,
      unknown
    >;
    const tag = txId === undefined ? {} : { txId };
    const client: object = new Proxy(
      {},
      {
        get: (_target, prop) => {
          if (prop === "$transaction") {
            // A transaction's client has no `$transaction`, as in Prisma.
            return txId === undefined ? transaction : undefined;
          }
          if (prop === "$queryRaw") {
            return (query: unknown, ...values: unknown[]) => {
              // The values are logged too, so a test can say which rows a
              // lock covered (`rawValues`).
              state.log.push({
                model: "$raw",
                method: "$queryRaw",
                args: query,
                values,
                ...tag,
              });
              // The booking row locks read the status and the window they
              // locked, and the write-rule re-check the creator and
              // custodian, of the row they locked.
              return Promise.resolve(
                rawText(query).includes('FROM "Booking"')
                  ? [
                      {
                        status: state.world.status,
                        ...storedBookingWindow(state, state.world.status),
                        creatorId: state.world.creatorId ?? USER,
                        custodianUserId: state.world.custodianUserId ?? USER,
                      },
                    ]
                  : []
              );
            };
          }
          return recording[prop];
        },
      }
    );
    return client;
  };

  const transaction = async (work: unknown) => {
    if (typeof work !== "function") {
      return Promise.all(work as unknown[]);
    }
    transactionsOpened += 1;
    const txId = transactionsOpened;
    // The recording client's `begin` / `commit` / `rollback` markers, tagged
    // with the transaction they open and close.
    const begin: DbCall = {
      model: "$transaction",
      method: "begin",
      args: null,
      txId,
    };
    state.log.push(begin);
    const worldBefore = state.world;
    try {
      const result = await (work as (tx: unknown) => unknown)(clientFor(txId));
      state.log.push({
        model: "$transaction",
        method: "commit",
        args: null,
        txId,
      });
      return result;
    } catch (cause) {
      // Roll back what this transaction's client wrote. A write through the
      // root client in the meantime committed on its own connection.
      const dropped = writesIn(state.log.filter((call) => call.txId === txId));
      state.rolledBack.push(...dropped);
      state.log = state.log.filter((call) => !dropped.includes(call));
      state.log.push({
        model: "$transaction",
        method: "rollback",
        args: null,
        txId,
      });
      // The world goes back to where the transaction began, and keeps the
      // slices the root client created on the booking in the meantime.
      state.world = state.log
        .slice(state.log.indexOf(begin) + 1)
        .filter((call) => call.txId === undefined && call.model === "booking")
        .reduce(
          (world, call) => withSlicesCreatedBy(world, call.args),
          worldBefore
        );
      throw cause;
    }
  };

  return clientFor();
}

/**
 * The transaction whose client made the call at `index`: its id, or -1 for a
 * call through the root client, inside an open transaction or not. Two calls
 * ran in the same transaction when both give the same id.
 *
 * @param log - The fake's call log
 * @param index - A call's position in `log`
 */
export function transactionOf(log: DbCall[], index: number): number {
  return log[index]?.txId ?? -1;
}

/**
 * Resets the fake between tests.
 *
 * @param state - The hoisted state
 * @param world - The booking this test starts from
 */
export function resetBookingWorld(state: BookingWorldState, world: World) {
  state.log = [];
  state.rolledBack = [];
  state.world = world;
}

/** The writes that committed. */
export function committedWrites(state: BookingWorldState) {
  return writesIn(state.log);
}
