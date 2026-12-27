// @vitest-environment node
/**
 * Every path that ends or maintains a booking still works while the booking
 * holds an out-of-service asset.
 *
 * Taking an asset out of service leaves its bookings as they are, and whatever
 * is already running may finish: the asset can come back, the booking can be
 * cancelled, archived, deleted, emptied, reverted, extended, approved and
 * copied, and the scheduled jobs still move it along. Only starts are refused
 * (`out-of-service-booking-starts.test.ts`).
 *
 * One row per path, each calling the real service with the real guards over
 * the same fake database the starts table uses. Every booking here holds an
 * out-of-service asset the fake would report to the guard, were the guard
 * asked: a row that resolves and commits its write was therefore not refused,
 * and never asked.
 *
 * A row the table does not list is an end nobody proved. Add one here
 * whenever a new path returns items, closes a booking or changes one that is
 * already running.
 *
 * @see {@link file://./../../app/modules/booking/out-of-service-guard.server.ts}
 * @see {@link file://./out-of-service-booking-starts.test.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DbCall } from "@helpers/recording-db";
import type {
  BookingWorldState,
  World,
  WorldAsset,
} from "@helpers/out-of-service-booking-world";
import {
  BOOKING_ID,
  KIT,
  ORG,
  USER,
  assetKitId,
  bookingWindow,
  committedWrites,
  resetBookingWorld,
} from "@helpers/out-of-service-booking-world";
import { accessFor } from "@helpers/role-access";
import { db } from "~/database/db.server";
import { mobileOutOfServiceRefusalFrom } from "~/modules/api/mobile-out-of-service.server";
import { bulkCheckinBookings } from "~/modules/booking/bulk-check-in-out.server";
import { BOOKING_SCHEDULER_EVENTS_ENUM } from "~/modules/booking/constants";
import { readBookingRequestVersion } from "~/modules/booking/request-version.server";
import {
  approveBooking,
  archiveBooking,
  cancelBooking,
  checkinAssets,
  checkinBooking,
  deleteBooking,
  duplicateBooking,
  extendBooking,
  partialCheckinBooking,
  removeAssets,
  revertBookingToDraft,
} from "~/modules/booking/service.server";
import { registerBookingWorkers } from "~/modules/booking/worker.server";
import { scheduler } from "~/utils/scheduler.server";

const fake = vi.hoisted(
  () =>
    ({
      log: [],
      rolledBack: [],
      read: () => null,
      world: { status: "DRAFT", assets: [], slices: [] },
    }) as unknown as BookingWorldState
);

// why: the database is the boundary under the services. Reads answer from
// `fake.world`, every write is recorded, and a transaction that throws rolls
// back (see the helper).
vi.mock("~/database/db.server", async () => {
  const { createBookingWorldDb } = await import(
    "@helpers/out-of-service-booking-world"
  );
  return { db: createBookingWorldDb(fake) };
});

// why: the settings read creates the row when it is missing, which would
// count as a write here. The workspace has ordinary settings.
vi.mock("~/modules/booking-settings/service.server", async (importOriginal) => {
  const { createBookingSettings: settings } = await import("@factories");
  return {
    ...(await importOriginal<
      typeof import("~/modules/booking-settings/service.server")
    >()),
    getBookingSettingsForOrganization: vi.fn().mockResolvedValue(settings()),
  };
});

// why: emails, push notifications and scheduled jobs leave the process. The
// scheduler's `work` is kept as a spy so the job handlers can be called.
vi.mock("~/emails/mail.server", () => ({ sendEmail: vi.fn() }));
vi.mock("~/modules/push/service.server", () => ({
  sendPush: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("~/utils/scheduler.server", () => ({
  scheduler: {
    cancel: vi.fn().mockResolvedValue(undefined),
    sendAfter: vi.fn().mockResolvedValue("job-1"),
    send: vi.fn().mockResolvedValue("job-1"),
    work: vi.fn().mockResolvedValue(undefined),
    createQueue: vi.fn().mockResolvedValue(undefined),
  },
  QueueNames: { bookingQueue: "booking-queue" },
}));

// why: who receives a booking's emails is read from several settings rows
// and pinned in its own suite; nobody is notified here.
vi.mock("~/modules/booking/notification-recipients.server", () => ({
  getBookingNotificationRecipients: vi.fn().mockResolvedValue([]),
}));

const HINTS = { timeZone: "UTC", locale: "en-US" } as never;
const ADMIN = accessFor([OrganizationRoles.ADMIN]);

const DRILL = "asset-drill";
const SAW = "asset-saw";
const LENS = "asset-lens";
const BODY = "asset-body";

/** The out-of-service asset every booking here holds, and one in service. */
const drill: WorldAsset = { id: DRILL, title: "Drill", outOfService: true };
const saw: WorldAsset = { id: SAW, title: "Saw" };
/** Camera Kit with an out-of-service member. */
const lens: WorldAsset = {
  id: LENS,
  title: "Lens",
  inKit: true,
  outOfService: true,
};
const body: WorldAsset = { id: BODY, title: "Body", inKit: true };

/** A booking with both loose assets out: the out-of-service one and another. */
const underway = (status: World["status"] = "ONGOING"): World => ({
  status,
  assets: [drill, saw],
  slices: [
    { assetId: DRILL, checkedOut: true },
    { assetId: SAW, checkedOut: true },
  ],
});

/** A booking that holds the out-of-service asset and has sent nothing out. */
const holding = (status: World["status"]): World => ({
  status,
  assets: [drill, saw],
  slices: [{ assetId: DRILL }, { assetId: SAW }],
});

/** The scanner's form: the asset ids being returned. */
function scanForm(assetIds: string[]) {
  const form = new FormData();
  assetIds.forEach((id, index) => form.append(`assetIds[${index}]`, id));
  return form;
}

/** Runs one scheduled booking job the way the queue worker does. */
async function runJob(eventType: BOOKING_SCHEDULER_EVENTS_ENUM) {
  await registerBookingWorkers();
  // scheduler.work is called with (queueName, options, callback)
  const work = vi.mocked(scheduler.work).mock.calls[0][2] as unknown as (job: {
    id: string;
    data: { id: string; hints: unknown; eventType: string };
    startedon: Date;
    retrycount: number;
    retrylimit: number;
  }) => Promise<void>;
  await work({
    id: "job-1",
    data: { id: BOOKING_ID, hints: HINTS, eventType },
    // The queue releases the overdue job once the booking's end has passed
    startedon: new Date(bookingWindow().to.getTime() + 60_000),
    retrycount: 0,
    retrylimit:
      eventType === BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler ? 2 : 0,
  });
}

/** One path that ends or maintains a booking. */
type Row = {
  /** The service, and the routes or jobs that call it. */
  name: string;
  world: () => World;
  run: () => Promise<unknown>;
  /** The write that shows the path did its work. */
  wrote: (writes: DbCall[]) => boolean;
};

/** Whether a booking write set this status. */
const setBookingStatus = (status: string) => (writes: DbCall[]) =>
  writes.some(
    (call) =>
      call.model === "booking" &&
      (call.args as { data?: { status?: string } }).data?.status === status
  );

const ROWS: Row[] = [
  {
    name: "checkinBooking (overview Check in, POST /api/mobile/bookings/checkin)",
    world: underway,
    run: () =>
      checkinBooking({
        id: BOOKING_ID,
        organizationId: ORG,
        hints: HINTS,
        userId: USER,
      }),
    wrote: setBookingStatus("COMPLETE"),
  },
  {
    name: "partialCheckinBooking returning the out-of-service asset (checkin-assets, POST /api/mobile/bookings/partial-checkin)",
    world: underway,
    run: () =>
      partialCheckinBooking({
        id: BOOKING_ID,
        organizationId: ORG,
        assetIds: [DRILL],
        userId: USER,
        hints: HINTS,
      }),
    wrote: (writes) =>
      writes.some((call) => call.model === "partialBookingCheckin"),
  },
  {
    name: "checkinAssets (overview partial check-in, scanner check-in)",
    world: underway,
    run: () =>
      checkinAssets({
        formData: scanForm([DRILL]),
        request: new Request("http://localhost/bookings/booking-1"),
        bookingId: BOOKING_ID,
        organizationId: ORG,
        userId: USER,
        authSession: { userId: USER } as never,
        provenance: { surface: "web", method: "scanned" },
      }),
    wrote: (writes) =>
      writes.some((call) => call.model === "partialBookingCheckin"),
  },
  {
    name: "bulkCheckinBookings (POST /api/bookings/bulk-actions, bookings list bulk check-in)",
    world: underway,
    run: () =>
      bulkCheckinBookings({
        bookingIds: [BOOKING_ID],
        organizationId: ORG,
        userId: USER,
        hints: HINTS,
        access: ADMIN,
      }),
    wrote: setBookingStatus("COMPLETE"),
  },
  {
    name: "cancelBooking of a reservation (overview Cancel, POST /api/mobile/bookings/cancel)",
    world: () => holding("RESERVED"),
    run: () =>
      cancelBooking({
        access: ADMIN,
        id: BOOKING_ID,
        organizationId: ORG,
        hints: HINTS,
        userId: USER,
      }),
    wrote: setBookingStatus("CANCELLED"),
  },
  {
    name: "cancelBooking of a booking that is underway (overview Cancel)",
    world: underway,
    run: () =>
      cancelBooking({
        access: ADMIN,
        id: BOOKING_ID,
        organizationId: ORG,
        hints: HINTS,
        userId: USER,
      }),
    wrote: setBookingStatus("CANCELLED"),
  },
  {
    name: "archiveBooking (overview Archive, POST /api/mobile/bookings/archive)",
    world: () => ({
      status: "COMPLETE",
      assets: [drill, saw],
      slices: [
        { assetId: DRILL, checkedOut: true, checkedIn: true },
        { assetId: SAW, checkedOut: true, checkedIn: true },
      ],
    }),
    run: () =>
      archiveBooking({ id: BOOKING_ID, organizationId: ORG, userId: USER }),
    wrote: setBookingStatus("ARCHIVED"),
  },
  {
    name: "deleteBooking (overview Delete, POST /api/mobile/bookings/delete)",
    world: () => holding("DRAFT"),
    run: () =>
      deleteBooking(
        { id: BOOKING_ID, organizationId: ORG },
        HINTS,
        USER,
        ADMIN
      ),
    wrote: (writes) =>
      writes.some(
        (call) => call.model === "booking" && call.method === "delete"
      ),
  },
  {
    name: "removeAssets removing the out-of-service asset (overview Remove, manage-assets, POST /api/mobile/bookings/remove-assets)",
    world: () => holding("RESERVED"),
    run: () =>
      removeAssets({
        access: ADMIN,
        booking: { id: BOOKING_ID, assetIds: [DRILL] },
        firstName: "Ada",
        lastName: "Lovelace",
        displayName: null,
        userId: USER,
        assets: [{ id: DRILL, title: "Drill" }],
        organizationId: ORG,
      }),
    wrote: (writes) =>
      writes.some(
        (call) => call.model === "bookingAsset" && call.method === "deleteMany"
      ),
  },
  {
    name: "removeAssets removing a kit with an out-of-service member (overview Remove kit, manage-kits)",
    world: () => ({
      status: "RESERVED",
      assets: [lens, body],
      slices: [
        { assetId: LENS, viaKit: true },
        { assetId: BODY, viaKit: true },
      ],
    }),
    run: () =>
      removeAssets({
        access: ADMIN,
        booking: { id: BOOKING_ID, assetIds: [LENS, BODY] },
        firstName: "Ada",
        lastName: "Lovelace",
        displayName: null,
        userId: USER,
        kitIds: [KIT.id],
        kits: [KIT],
        organizationId: ORG,
      }),
    wrote: (writes) =>
      writes.some(
        (call) => call.model === "bookingAsset" && call.method === "deleteMany"
      ),
  },
  {
    name: "revertBookingToDraft (overview Revert to draft)",
    world: () => holding("RESERVED"),
    run: () =>
      revertBookingToDraft({
        id: BOOKING_ID,
        organizationId: ORG,
        access: ADMIN,
        userId: USER,
        hints: HINTS,
      }),
    wrote: setBookingStatus("DRAFT"),
  },
  {
    name: "extendBooking (overview Extend, POST /api/mobile/bookings/extend)",
    world: underway,
    run: () =>
      extendBooking({
        id: BOOKING_ID,
        organizationId: ORG,
        newEndDate: new Date(bookingWindow().to.getTime() + 86_400_000),
        hints: HINTS,
        userId: USER,
        access: ADMIN,
        roles: [OrganizationRoles.ADMIN],
      }),
    wrote: (writes) =>
      writes.some(
        (call) =>
          call.model === "booking" &&
          Boolean((call.args as { data?: { to?: Date } }).data?.to)
      ),
  },
  {
    name: "duplicateBooking (overview Duplicate, POST /api/mobile/bookings/duplicate)",
    world: () => ({
      status: "COMPLETE",
      assets: [drill, saw, lens, body],
      slices: [
        { assetId: DRILL, checkedOut: true, checkedIn: true },
        { assetId: SAW, checkedOut: true, checkedIn: true },
        { assetId: LENS, viaKit: true, checkedOut: true, checkedIn: true },
        { assetId: BODY, viaKit: true, checkedOut: true, checkedIn: true },
      ],
    }),
    run: () =>
      duplicateBooking({
        bookingId: BOOKING_ID,
        organizationId: ORG,
        userId: USER,
        ...bookingWindow("DRAFT"),
        request: new Request("http://localhost/bookings/booking-1"),
        access: ADMIN,
      }),
    wrote: (writes) =>
      writes.some(
        (call) => call.model === "booking" && call.method === "create"
      ),
  },
  {
    name: "overdue job (booking-overdue-handler)",
    world: underway,
    run: () => runJob(BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler),
    wrote: setBookingStatus("OVERDUE"),
  },
  {
    name: "auto-archive job (booking-auto-archive-handler)",
    world: () => ({
      status: "COMPLETE",
      assets: [drill, saw],
      slices: [
        { assetId: DRILL, checkedOut: true, checkedIn: true },
        { assetId: SAW, checkedOut: true, checkedIn: true },
      ],
    }),
    run: () => runJob(BOOKING_SCHEDULER_EVENTS_ENUM.autoArchiveHandler),
    wrote: setBookingStatus("ARCHIVED"),
  },
];

beforeEach(() => {
  vi.clearAllMocks();
});

describe.each(ROWS)("$name", (row) => {
  it("still works while the booking holds an out-of-service asset", async () => {
    resetBookingWorld(fake, row.world());

    let thrown: unknown = null;
    try {
      await row.run();
    } catch (error) {
      thrown = error;
    }

    expect(mobileOutOfServiceRefusalFrom(thrown)).toBeNull();
    expect(thrown).toBeNull();
    expect(row.wrote(committedWrites(fake))).toBe(true);
  });
});

describe("approving a pending request", () => {
  it("approves a reservation that holds an out-of-service asset", async () => {
    resetBookingWorld(fake, { ...holding("RESERVED"), pendingApproval: true });

    // The approver approves the request as they saw it.
    const reviewedVersion = await readBookingRequestVersion(db, {
      bookingId: BOOKING_ID,
      organizationId: ORG,
    });
    await approveBooking({
      id: BOOKING_ID,
      organizationId: ORG,
      userId: USER,
      hints: HINTS,
      reviewedVersion: reviewedVersion ?? "",
    });

    expect(
      committedWrites(fake).some(
        (call) =>
          call.model === "booking" &&
          Boolean(
            (call.args as { data?: { approvedAt?: Date } }).data?.approvedAt
          )
      )
    ).toBe(true);
  });
});

describe("duplicating a booking", () => {
  it("keeps the out-of-service asset and the kit's out-of-service member in the new draft", async () => {
    resetBookingWorld(fake, {
      status: "COMPLETE",
      assets: [drill, saw, lens, body],
      slices: [
        { assetId: DRILL, checkedOut: true, checkedIn: true },
        { assetId: SAW, checkedOut: true, checkedIn: true },
        { assetId: LENS, viaKit: true, checkedOut: true, checkedIn: true },
        { assetId: BODY, viaKit: true, checkedOut: true, checkedIn: true },
      ],
    });

    const result = await duplicateBooking({
      bookingId: BOOKING_ID,
      organizationId: ORG,
      userId: USER,
      ...bookingWindow("DRAFT"),
      request: new Request("http://localhost/bookings/booking-1"),
      access: ADMIN,
    });

    const created = committedWrites(fake).find(
      (call) => call.model === "booking" && call.method === "create"
    );
    const rows = (
      created?.args as {
        data: {
          bookingAssets: {
            create: Array<{ assetId: string; assetKitId: string | null }>;
          };
        };
      }
    ).data.bookingAssets.create;

    // Unlike an archived asset, an out-of-service one is expected back: the
    // copy keeps it, and Reserve refuses the draft until it is fixed.
    expect(
      rows
        .map((slice) => [slice.assetId, slice.assetKitId])
        .sort(([a], [b]) => String(a).localeCompare(String(b)))
    ).toEqual([
      [BODY, assetKitId(BODY)],
      [DRILL, null],
      [LENS, assetKitId(LENS)],
      [SAW, null],
    ]);
    // Nothing is reported as left out of the copy.
    expect(result).toMatchObject({ droppedArchivedCount: 0 });
  });
});
