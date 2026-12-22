// @vitest-environment node
/**
 * Every entry point that starts something on a booking refuses an
 * out-of-service asset, and a kit holding one, before anything is committed.
 *
 * One row per start: adding to a booking (create, manage, add to existing,
 * bulk add, scan), reserving, checking out (full, bulk, scanned, remaining)
 * and fulfil-and-check-out. Each row names the routes that reach it and calls
 * the service those routes call, with the real services and guards; only the
 * database is faked, one level down (`@helpers/out-of-service-booking-world`).
 * The fake answers the guards' reads by their `where`, records every write,
 * and rolls a failed transaction back as the database does. The phone's
 * routes are called themselves at the end, because their HTTP envelope
 * (status 400, `reason`, the refused ids) is part of the contract.
 *
 * Each row runs twice. With the asset out of service: the shared sentence,
 * `reason: "out-of-service"`, the refused ids, status 400, and no committed
 * write. With the same asset in service: the call completes with no error
 * and commits its writes, which is what shows the refusal came from the
 * asset's state and from nothing else in the fixture.
 *
 * A row the table does not list is a start nobody proved. Add one here
 * whenever a new path adds to a booking, reserves it or sends items out.
 *
 * @see {@link file://./../../app/modules/booking/out-of-service-guard.server.ts}
 * @see {@link file://./out-of-service-booking-ends.test.ts} the paths that stay open
 * @see {@link file://./out-of-service-custody-starts.test.ts} the custody half
 */
import { OrganizationRoles } from "@prisma/client";
import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { mobileUserContext } from "@helpers/mobile-user-context";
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
  bookingWindow,
  committedWrites,
  resetBookingWorld,
  transactionOf,
} from "@helpers/out-of-service-booking-world";
import type { DbCall } from "@helpers/recording-db";
import { rawText, rawValues } from "@helpers/recording-db";
import { accessFor } from "@helpers/role-access";
import { getMobileUserContext } from "~/modules/api/mobile-auth.server";
import { mobileOutOfServiceRefusalFrom } from "~/modules/api/mobile-out-of-service.server";
import { bulkCheckoutBookings } from "~/modules/booking/bulk-check-in-out.server";
import { fulfilAndCheckOut } from "~/modules/booking/fulfil-and-checkout.server";
import {
  addScannedAssetsToBooking,
  buildKitSlicesForBooking,
  cancelBooking,
  checkoutBooking,
  checkoutRemainingAssets,
  createBooking,
  deleteBooking,
  getBookingFlags,
  getOutOfServiceKitMembersStillToGoOut,
  partialCheckoutBooking,
  processBooking,
  removeAssets,
  reserveBooking,
  updateBookingAssets,
} from "~/modules/booking/service.server";
import { action as mobileAddScannedAssets } from "~/routes/api+/mobile+/bookings.add-scanned-assets";
import { action as mobileCheckout } from "~/routes/api+/mobile+/bookings.checkout";
import { action as mobileCreate } from "~/routes/api+/mobile+/bookings.create";
import { action as mobileFulfilAndCheckout } from "~/routes/api+/mobile+/bookings.fulfil-and-checkout";
import { action as mobilePartialCheckout } from "~/routes/api+/mobile+/bookings.partial-checkout";
import { action as mobileReserve } from "~/routes/api+/mobile+/bookings.reserve";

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

// why: React Router's data() is replaced so the phone's routes return a real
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

// why: who may put an asset back only changes the refusal's last sentence.
// Granted here, so every row reads "or put it back in service".
vi.mock(
  "~/utils/permissions/permission.validator.server",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("~/utils/permissions/permission.validator.server")
    >()),
    hasPermission: vi.fn().mockResolvedValue(true),
  })
);

// why: mobile authentication talks to Supabase; the phone rows start from an
// authenticated member whose access comes from the real role policy.
vi.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vi.fn().mockResolvedValue({ user: { id: "user-1" } }),
  requireOrganizationAccess: vi.fn().mockResolvedValue("org-1"),
  requireMobilePermission: vi.fn().mockResolvedValue(undefined),
  assertMobileCanUseBookings: vi.fn().mockResolvedValue(undefined),
  getMobileUserContext: vi.fn(),
}));

// why: the rate limiter keeps in-process counters across tests.
vi.mock("~/utils/rate-limit.server", () => ({
  enforceUserRateLimit: vi.fn().mockResolvedValue(undefined),
}));

// why: the settings read creates the row when it is missing, which would
// count as a write here. The workspace has ordinary settings: no explicit
// check-out, no approval.
vi.mock("~/modules/booking-settings/service.server", async (importOriginal) => {
  const { createBookingSettings: settings } = await import("@factories");
  return {
    ...(await importOriginal<
      typeof import("~/modules/booking-settings/service.server")
    >()),
    getBookingSettingsForOrganization: vi.fn().mockResolvedValue(settings()),
  };
});

// why: working hours are a settings row the phone's reserve route validates
// against; none are configured here.
vi.mock("~/modules/working-hours/service.server", () => ({
  getWorkingHoursForOrganization: vi
    .fn()
    .mockResolvedValue({ enabled: false, overrides: [], weeklySchedule: {} }),
}));

// why: emails, push notifications and scheduled jobs leave the process. They
// run only after a check-out or reservation has committed, which the
// in-service half of each row reaches.
vi.mock("~/emails/mail.server", () => ({ sendEmail: vi.fn() }));
vi.mock("~/modules/push/service.server", () => ({
  sendPush: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("~/utils/scheduler.server", () => ({
  scheduler: {
    cancel: vi.fn().mockResolvedValue(undefined),
    sendAfter: vi.fn().mockResolvedValue("job-1"),
    send: vi.fn().mockResolvedValue("job-1"),
  },
  QueueNames: { bookingQueue: "booking-queue" },
}));

const HINTS = { timeZone: "UTC", locale: "en-US" } as never;
const ADMIN = accessFor([OrganizationRoles.ADMIN]);
/** A member who may write only the bookings they hold, or created and still see. */
const BASE = accessFor([OrganizationRoles.BASE]);

const DRILL = "asset-drill";
const SAW = "asset-saw";
const LENS = "asset-lens";
const BODY = "asset-body";

/** The loose asset the rows break, and one that stays in service. */
const drill = (broken: boolean): WorldAsset => ({
  id: DRILL,
  title: "Drill",
  outOfService: broken,
});
const saw: WorldAsset = { id: SAW, title: "Saw" };
/** Camera Kit: Lens is the member the rows break, Body stays in service. */
const lens = (broken: boolean): WorldAsset => ({
  id: LENS,
  title: "Lens",
  inKit: true,
  outOfService: broken,
});
const body: WorldAsset = { id: BODY, title: "Body", inKit: true };

/** The kit's slice specs, resolved the way every kit route resolves them. */
const kitSlices = () =>
  buildKitSlicesForBooking({ kitIds: [KIT.id], organizationId: ORG });

/** A FormData with nothing in it, for the services that read optional fields. */
const emptyForm = () => new FormData();

const SENTENCES = {
  addOne:
    '"Drill" is out of service and cannot be added to a booking. Put it back in service first.',
  addFromList:
    '"Drill" is out of service and cannot be added to a booking. Remove it from the list and try again.',
  addKit:
    'Kit "Camera Kit" cannot be added to a booking because "Lens" is out of service. Put it back in service or remove it from the kit first.',
  reserve:
    '"Drill" is out of service and cannot be reserved. Remove it from the booking or put it back in service.',
  reserveKit:
    'Kit "Camera Kit" cannot be reserved because "Lens" is out of service. Remove the kit from the booking or put it back in service.',
  checkout:
    '"Drill" is out of service and cannot be checked out. Remove it from the booking or put it back in service.',
  checkoutFromList:
    '"Drill" is out of service and cannot be checked out. Remove it from the list and try again.',
  checkoutKit:
    'Kit "Camera Kit" cannot be checked out because "Lens" is out of service. Remove the kit from the booking or put it back in service.',
};

/** One start entry point. */
type Row = {
  /** The service the routes call, and the routes that call it. */
  name: string;
  /** The world, with the row's asset out of service or in service. */
  world: (broken: boolean) => World;
  run: () => Promise<unknown>;
  /** The guard's own sentence. */
  message: string;
  outOfServiceAssetIds: string[];
  outOfServiceKitIds?: string[];
};

const newBooking = () => ({
  name: "Shoot",
  description: null,
  creatorId: USER,
  organizationId: ORG,
  custodianTeamMemberId: "tm-1",
  tags: [],
  ...bookingWindow("DRAFT"),
});

const ROWS: Row[] = [
  {
    name: "createBooking with an asset (POST /bookings/new, POST /api/mobile/bookings/create)",
    world: (broken) => ({
      status: "DRAFT",
      assets: [drill(broken)],
      slices: [],
    }),
    run: () =>
      createBooking({ booking: newBooking(), assetIds: [DRILL], hints: HINTS }),
    message: SENTENCES.addOne,
    outOfServiceAssetIds: [DRILL],
  },
  {
    name: "createBooking with a kit (POST /bookings/new, kits create-new-booking)",
    world: (broken) => ({
      status: "DRAFT",
      assets: [lens(broken), body],
      slices: [],
    }),
    run: async () =>
      createBooking({
        booking: newBooking(),
        assetIds: [],
        kitSlices: await kitSlices(),
        hints: HINTS,
      }),
    message: SENTENCES.addKit,
    outOfServiceAssetIds: [LENS],
    outOfServiceKitIds: [KIT.id],
  },
  {
    name: "updateBookingAssets with an asset (manage-assets)",
    world: (broken) => ({
      status: "DRAFT",
      assets: [drill(broken)],
      slices: [],
    }),
    run: () =>
      updateBookingAssets({
        id: BOOKING_ID,
        organizationId: ORG,
        assetIds: [DRILL],
        userId: USER,
        access: ADMIN,
      }),
    message: SENTENCES.addOne,
    outOfServiceAssetIds: [DRILL],
  },
  {
    name: "updateBookingAssets with a kit (manage-kits, kits add-to-existing-booking)",
    world: (broken) => ({
      status: "DRAFT",
      assets: [lens(broken), body],
      slices: [],
    }),
    run: async () =>
      updateBookingAssets({
        id: BOOKING_ID,
        organizationId: ORG,
        assetIds: [],
        kitIds: [KIT.id],
        kitSlices: await kitSlices(),
        userId: USER,
        access: ADMIN,
      }),
    message: SENTENCES.addKit,
    outOfServiceAssetIds: [LENS],
    outOfServiceKitIds: [KIT.id],
  },
  {
    name: "processBooking (assets add-to-existing-booking, POST /api/assets/add-to-booking bulk add)",
    world: (broken) => ({
      status: "DRAFT",
      assets: [drill(broken), saw],
      slices: [],
    }),
    run: async () => {
      const { finalAssetIds } = await processBooking(
        BOOKING_ID,
        [DRILL, SAW],
        ORG,
        { userId: USER, access: ADMIN }
      );
      // What both routes do next with the ids the check let through.
      return updateBookingAssets({
        id: BOOKING_ID,
        organizationId: ORG,
        assetIds: finalAssetIds,
        userId: USER,
        access: ADMIN,
      });
    },
    message: SENTENCES.addFromList,
    outOfServiceAssetIds: [DRILL],
  },
  {
    name: "addScannedAssetsToBooking with an asset (scan-assets, POST /api/mobile/bookings/add-scanned-assets)",
    world: (broken) => ({
      status: "DRAFT",
      assets: [drill(broken)],
      slices: [],
    }),
    run: () =>
      addScannedAssetsToBooking({
        assetIds: [DRILL],
        kitIds: [],
        bookingId: BOOKING_ID,
        organizationId: ORG,
        userId: USER,
        access: ADMIN,
      }),
    message: SENTENCES.addFromList,
    outOfServiceAssetIds: [DRILL],
  },
  {
    name: "addScannedAssetsToBooking with a kit (scan-assets, POST /api/mobile/bookings/add-scanned-assets)",
    world: (broken) => ({
      status: "DRAFT",
      assets: [lens(broken), body],
      slices: [],
    }),
    run: async () =>
      addScannedAssetsToBooking({
        assetIds: [],
        kitIds: [KIT.id],
        kitSlices: await kitSlices(),
        bookingId: BOOKING_ID,
        organizationId: ORG,
        userId: USER,
        access: ADMIN,
      }),
    message: SENTENCES.addKit,
    outOfServiceAssetIds: [LENS],
    outOfServiceKitIds: [KIT.id],
  },
  {
    name: "reserveBooking holding an asset (overview Reserve, POST /api/mobile/bookings/reserve)",
    world: (broken) => ({
      status: "DRAFT",
      assets: [drill(broken), saw],
      slices: [{ assetId: DRILL }, { assetId: SAW }],
    }),
    run: () =>
      reserveBooking({
        access: ADMIN,
        id: BOOKING_ID,
        organizationId: ORG,
        hints: HINTS,
        alertsOrgOnReservation: false,
        actorApprovalSetting: null,
        tags: [],
        userId: USER,
        name: "Shoot",
        custodianTeamMemberId: "tm-1",
        ...bookingWindow("DRAFT"),
      }),
    message: SENTENCES.reserve,
    outOfServiceAssetIds: [DRILL],
  },
  {
    name: "reserveBooking holding a kit (overview Reserve, POST /api/mobile/bookings/reserve)",
    world: (broken) => ({
      status: "DRAFT",
      assets: [lens(broken), body],
      slices: [
        { assetId: LENS, viaKit: true },
        { assetId: BODY, viaKit: true },
      ],
    }),
    run: () =>
      reserveBooking({
        access: ADMIN,
        id: BOOKING_ID,
        organizationId: ORG,
        hints: HINTS,
        alertsOrgOnReservation: false,
        actorApprovalSetting: null,
        tags: [],
        userId: USER,
        name: "Shoot",
        custodianTeamMemberId: "tm-1",
        ...bookingWindow("DRAFT"),
      }),
    message: SENTENCES.reserveKit,
    outOfServiceAssetIds: [LENS],
    outOfServiceKitIds: [KIT.id],
  },
  {
    name: "checkoutBooking holding an asset (overview Check out, bookings list quick check-out, POST /api/mobile/bookings/checkout)",
    world: (broken) => ({
      status: "RESERVED",
      assets: [drill(broken), saw],
      slices: [{ assetId: DRILL }, { assetId: SAW }],
    }),
    run: () =>
      checkoutBooking({
        access: ADMIN,
        id: BOOKING_ID,
        organizationId: ORG,
        hints: HINTS,
        userId: USER,
        ...bookingWindow(),
      }),
    message: SENTENCES.checkout,
    outOfServiceAssetIds: [DRILL],
  },
  {
    name: "checkoutBooking holding a kit (overview Check out, POST /api/mobile/bookings/checkout)",
    world: (broken) => ({
      status: "RESERVED",
      assets: [lens(broken), body],
      slices: [
        { assetId: LENS, viaKit: true },
        { assetId: BODY, viaKit: true },
      ],
    }),
    run: () =>
      checkoutBooking({
        access: ADMIN,
        id: BOOKING_ID,
        organizationId: ORG,
        hints: HINTS,
        userId: USER,
        ...bookingWindow(),
      }),
    message: SENTENCES.checkoutKit,
    outOfServiceAssetIds: [LENS],
    outOfServiceKitIds: [KIT.id],
  },
  {
    name: "bulkCheckoutBookings (POST /api/bookings/bulk-actions, bookings list bulk check-out)",
    world: (broken) => ({
      status: "RESERVED",
      assets: [drill(broken), saw],
      slices: [{ assetId: DRILL }, { assetId: SAW }],
    }),
    run: () =>
      bulkCheckoutBookings({
        bookingIds: [BOOKING_ID],
        organizationId: ORG,
        userId: USER,
        hints: HINTS,
        access: ADMIN,
      }),
    message: SENTENCES.checkout,
    outOfServiceAssetIds: [DRILL],
  },
  {
    name: "partialCheckoutBooking scanning an asset (checkout-assets, overview partial check-out, POST /api/mobile/bookings/partial-checkout)",
    world: (broken) => ({
      status: "ONGOING",
      assets: [drill(broken), saw],
      slices: [{ assetId: DRILL }, { assetId: SAW, checkedOut: true }],
    }),
    run: () =>
      partialCheckoutBooking({
        access: ADMIN,
        id: BOOKING_ID,
        organizationId: ORG,
        assetIds: [DRILL],
        userId: USER,
        hints: HINTS,
      }),
    message: SENTENCES.checkout,
    outOfServiceAssetIds: [DRILL],
  },
  {
    name: "partialCheckoutBooking scanning a kit's other member (checkout-assets, POST /api/mobile/bookings/partial-checkout)",
    world: (broken) => ({
      status: "ONGOING",
      assets: [lens(broken), body, saw],
      slices: [
        { assetId: LENS, viaKit: true },
        { assetId: BODY, viaKit: true },
        { assetId: SAW, checkedOut: true },
      ],
    }),
    // The client leaves the out-of-service member out of the kit's scan; the
    // server still refuses the kit whole.
    run: () =>
      partialCheckoutBooking({
        access: ADMIN,
        id: BOOKING_ID,
        organizationId: ORG,
        assetIds: [BODY],
        userId: USER,
        hints: HINTS,
      }),
    message: SENTENCES.checkoutKit,
    outOfServiceAssetIds: [LENS],
    outOfServiceKitIds: [KIT.id],
  },
  {
    name: "checkoutRemainingAssets (overview Check out remaining, bookings list Check out remaining)",
    world: (broken) => ({
      status: "ONGOING",
      assets: [drill(broken), saw],
      slices: [{ assetId: DRILL }, { assetId: SAW, checkedOut: true }],
    }),
    run: () =>
      checkoutRemainingAssets({
        access: ADMIN,
        formData: emptyForm(),
        request: new Request("http://localhost/bookings/booking-1"),
        bookingId: BOOKING_ID,
        organizationId: ORG,
        userId: USER,
        authSession: { userId: USER } as never,
        provenance: { surface: "web", method: "quick" },
      }),
    message: SENTENCES.checkout,
    outOfServiceAssetIds: [DRILL],
  },
  {
    name: "checkoutRemainingAssets holding a kit (overview Check out remaining, bookings list Check out remaining)",
    world: (broken) => ({
      status: "ONGOING",
      assets: [lens(broken), body, saw],
      slices: [
        { assetId: LENS, viaKit: true },
        { assetId: BODY, viaKit: true },
        { assetId: SAW, checkedOut: true },
      ],
    }),
    // The remaining items include the out-of-service member itself; the kit
    // is refused whole, with the kit named, not the member as a loose asset.
    run: () =>
      checkoutRemainingAssets({
        access: ADMIN,
        formData: emptyForm(),
        request: new Request("http://localhost/bookings/booking-1"),
        bookingId: BOOKING_ID,
        organizationId: ORG,
        userId: USER,
        authSession: { userId: USER } as never,
        provenance: { surface: "web", method: "quick" },
      }),
    message: SENTENCES.checkoutKit,
    outOfServiceAssetIds: [LENS],
    outOfServiceKitIds: [KIT.id],
  },
  {
    name: "fulfilAndCheckOut of a reservation that already holds the asset (overview fulfil-and-checkout, POST /api/mobile/bookings/fulfil-and-checkout)",
    world: (broken) => ({
      status: "RESERVED",
      assets: [drill(broken), saw],
      slices: [{ assetId: DRILL }],
    }),
    // The scan names only the in-service asset; the one already on the
    // booking leaves with the same check-out.
    run: () =>
      fulfilAndCheckOut({
        access: ADMIN,
        bookingId: BOOKING_ID,
        organizationId: ORG,
        userId: USER,
        assetIds: [SAW],
        hints: HINTS,
        requireExplicitCheckout: false,
      }),
    message: SENTENCES.checkout,
    outOfServiceAssetIds: [DRILL],
  },
  {
    name: "fulfilAndCheckOut scanning the asset onto a reservation (overview fulfil-and-checkout, POST /api/mobile/bookings/fulfil-and-checkout)",
    world: (broken) => ({
      status: "RESERVED",
      assets: [drill(broken), saw],
      slices: [{ assetId: SAW }],
    }),
    run: () =>
      fulfilAndCheckOut({
        access: ADMIN,
        bookingId: BOOKING_ID,
        organizationId: ORG,
        userId: USER,
        assetIds: [DRILL],
        hints: HINTS,
        requireExplicitCheckout: false,
      }),
    message: SENTENCES.addFromList,
    outOfServiceAssetIds: [DRILL],
  },
  {
    name: "fulfilAndCheckOut scanning only what leaves, the asset among it (explicit check-out, ongoing booking)",
    world: (broken) => ({
      status: "ONGOING",
      assets: [drill(broken), saw],
      slices: [{ assetId: DRILL }],
    }),
    // Saw is new and would be assigned in the first of two transactions;
    // Drill is already on the booking and would be refused in the second.
    run: () =>
      fulfilAndCheckOut({
        access: ADMIN,
        bookingId: BOOKING_ID,
        organizationId: ORG,
        userId: USER,
        assetIds: [SAW, DRILL],
        hints: HINTS,
        requireExplicitCheckout: true,
      }),
    message: SENTENCES.checkoutFromList,
    outOfServiceAssetIds: [DRILL],
  },
];

/** Runs a row and returns what it threw, or `null` when it resolved. */
/**
 * Someone else's draft is out of reach for every role. Each service re-reads
 * the booking's status and creator under its row lock, so a booking that
 * became another member's draft after the caller's own check is refused
 * before anything is written.
 */
describe("a booking that is someone else's draft is refused under the lock", () => {
  const SOMEONE_ELSE = "user-someone-else";

  it.each([
    {
      name: "reserveBooking",
      run: () =>
        reserveBooking({
          access: ADMIN,
          id: BOOKING_ID,
          organizationId: ORG,
          hints: HINTS,
          alertsOrgOnReservation: false,
          actorApprovalSetting: null,
          tags: [],
          userId: USER,
          name: "Shoot",
          custodianTeamMemberId: "tm-1",
          ...bookingWindow("DRAFT"),
        }),
    },
    {
      name: "checkoutBooking",
      run: () =>
        checkoutBooking({
          access: ADMIN,
          id: BOOKING_ID,
          organizationId: ORG,
          hints: HINTS,
          userId: USER,
          ...bookingWindow("DRAFT"),
        }),
    },
    {
      name: "addScannedAssetsToBooking",
      run: () =>
        addScannedAssetsToBooking({
          assetIds: [SAW],
          kitIds: [],
          bookingId: BOOKING_ID,
          organizationId: ORG,
          userId: USER,
          access: ADMIN,
        }),
    },
    {
      name: "updateBookingAssets",
      run: () =>
        updateBookingAssets({
          id: BOOKING_ID,
          organizationId: ORG,
          assetIds: [SAW],
          userId: USER,
          access: ADMIN,
        }),
    },
    {
      name: "deleteBooking",
      run: () =>
        deleteBooking(
          { id: BOOKING_ID, organizationId: ORG },
          HINTS,
          USER,
          ADMIN
        ),
    },
  ])("$name refuses with 403 and commits nothing", async ({ run }) => {
    resetBookingWorld(fake, {
      status: "DRAFT",
      creatorId: SOMEONE_ELSE,
      assets: [drill(false), saw],
      slices: [{ assetId: DRILL }],
    });

    const error = await errorOf(run);

    expect(error).toMatchObject({ status: 403 });
    expect(committedWrites(fake)).toEqual([]);
  });
});

describe("a restricted member who no longer holds the booking is refused under the lock", () => {
  // The route's ownership check passed on an earlier read; by the time the
  // write locks the row, another member created and holds the booking.
  const SOMEONE_ELSE = "user-someone-else";

  it.each([
    {
      name: "checkoutBooking",
      run: () =>
        checkoutBooking({
          id: BOOKING_ID,
          organizationId: ORG,
          hints: HINTS,
          userId: USER,
          access: BASE,
          ...bookingWindow(),
        }),
    },
    {
      name: "partialCheckoutBooking",
      run: () =>
        partialCheckoutBooking({
          id: BOOKING_ID,
          organizationId: ORG,
          assetIds: [SAW],
          userId: USER,
          access: BASE,
          hints: HINTS,
        }),
    },
    {
      name: "cancelBooking",
      run: () =>
        cancelBooking({
          id: BOOKING_ID,
          organizationId: ORG,
          hints: HINTS,
          userId: USER,
          access: BASE,
        }),
    },
    {
      name: "deleteBooking",
      run: () =>
        deleteBooking(
          { id: BOOKING_ID, organizationId: ORG },
          HINTS,
          USER,
          BASE
        ),
    },
    {
      name: "removeAssets",
      run: () =>
        removeAssets({
          access: BASE,
          booking: { id: BOOKING_ID, assetIds: [SAW] },
          firstName: "Ada",
          lastName: "Lovelace",
          displayName: null,
          userId: USER,
          assets: [{ id: SAW, title: "Saw" }],
          organizationId: ORG,
        }),
    },
    {
      // Fulfil and check out skips the add rule (`access: null`); the write
      // rule still runs, on the member's own access.
      name: "addScannedAssetsToBooking",
      run: () =>
        addScannedAssetsToBooking({
          assetIds: [DRILL],
          kitIds: [],
          bookingId: BOOKING_ID,
          organizationId: ORG,
          userId: USER,
          access: null,
          actorAccess: BASE,
        }),
    },
  ])("$name refuses with 403 and commits nothing", async ({ run }) => {
    resetBookingWorld(fake, {
      status: "RESERVED",
      creatorId: SOMEONE_ELSE,
      custodianUserId: SOMEONE_ELSE,
      assets: [drill(false), saw],
      slices: [{ assetId: SAW }],
    });

    const error = await errorOf(run);

    expect(error).toMatchObject({
      status: 403,
      message:
        "You can only change bookings you hold, or created and can still see.",
    });
    expect(committedWrites(fake)).toEqual([]);
  });
});

async function errorOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return null;
  } catch (error) {
    return error;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getMobileUserContext).mockResolvedValue(
    mobileUserContext({
      roles: [OrganizationRoles.ADMIN],
      canUseBarcodes: false,
    }) as unknown as Awaited<ReturnType<typeof getMobileUserContext>>
  );
});

describe.each(ROWS)("$name", (row) => {
  it("refuses with the shared sentence and commits nothing", async () => {
    resetBookingWorld(fake, row.world(true));

    const error = await errorOf(row.run);

    expect(error).toMatchObject({ status: 400 });
    expect(mobileOutOfServiceRefusalFrom(error)).toEqual({
      message: row.message,
      reason: "out-of-service",
      outOfServiceAssetIds: row.outOfServiceAssetIds,
      ...(row.outOfServiceKitIds && {
        outOfServiceKitIds: row.outOfServiceKitIds,
      }),
    });
    expect(committedWrites(fake)).toEqual([]);
    // Refused before the first write: nothing was written to roll back.
    expect(fake.rolledBack).toEqual([]);
  });

  it("completes and commits its writes when the asset is in service", async () => {
    resetBookingWorld(fake, row.world(false));

    const error = await errorOf(row.run);

    expect(error).toBeNull();
    expect(committedWrites(fake).length).toBeGreaterThan(0);
  });
});

describe("the batch refusal names the booking", () => {
  it("bulk check-out says which booking holds the asset and that nothing changed", async () => {
    resetBookingWorld(fake, {
      status: "RESERVED",
      assets: [drill(true), saw],
      slices: [{ assetId: DRILL }, { assetId: SAW }],
    });

    const error = await errorOf(() =>
      bulkCheckoutBookings({
        bookingIds: [BOOKING_ID],
        organizationId: ORG,
        userId: USER,
        hints: HINTS,
        access: ADMIN,
      })
    );

    expect(error).toMatchObject({
      status: 400,
      title: "Nothing was changed",
      message: `"Shoot": ${SENTENCES.checkout} Nothing was changed.`,
    });
  });
});

/** The committed slice writes whose arguments name `assetId` or its slice. */
function sliceWritesNaming(assetId: string) {
  return committedWrites(fake).filter(
    (call) =>
      call.model === "bookingAsset" &&
      JSON.stringify(call.args).includes(assetId)
  );
}

/**
 * A slice write that sends an asset out: stamped out, check-in cleared,
 * through a transaction's client.
 */
const SENDS_OUT = {
  model: "bookingAsset",
  method: "updateMany",
  args: expect.objectContaining({
    data: {
      checkedOutAt: expect.any(Date),
      checkedOutById: USER,
      checkedInAt: null,
      checkedInById: null,
    },
  }),
  txId: expect.any(Number),
};

describe("only what would leave is refused", () => {
  it("lets the other items of an ongoing booking be scanned out while it holds an out-of-service asset", async () => {
    resetBookingWorld(fake, {
      status: "ONGOING",
      assets: [drill(true), saw, { id: "asset-level", title: "Level" }],
      slices: [
        { assetId: DRILL },
        { assetId: SAW },
        { assetId: "asset-level", checkedOut: true },
      ],
    });

    const error = await errorOf(() =>
      partialCheckoutBooking({
        access: ADMIN,
        id: BOOKING_ID,
        organizationId: ORG,
        assetIds: [SAW],
        userId: USER,
        hints: HINTS,
      })
    );

    expect(error).toBeNull();
    expect(mobileOutOfServiceRefusalFrom(error)).toBeNull();
    expect(
      committedWrites(fake).some(
        (call) => call.model === "partialBookingCheckout"
      )
    ).toBe(true);
    // The scanned slice was stamped as sent out; the drill's was not written.
    expect(sliceWritesNaming(SAW)).toContainEqual(SENDS_OUT);
    expect(sliceWritesNaming(DRILL)).toEqual([]);
  });

  it("does not hold a kit back over a member the booking already sent out", async () => {
    resetBookingWorld(fake, {
      status: "ONGOING",
      assets: [lens(true), body],
      slices: [
        { assetId: LENS, viaKit: true, checkedOut: true },
        { assetId: BODY, viaKit: true },
      ],
    });

    const error = await errorOf(() =>
      partialCheckoutBooking({
        access: ADMIN,
        id: BOOKING_ID,
        organizationId: ORG,
        assetIds: [BODY],
        userId: USER,
        hints: HINTS,
      })
    );

    expect(error).toBeNull();
    expect(mobileOutOfServiceRefusalFrom(error)).toBeNull();
    expect(
      committedWrites(fake).some(
        (call) => call.model === "partialBookingCheckout"
      )
    ).toBe(true);
    // The body was stamped as sent out; the lens keeps its first stamp.
    expect(sliceWritesNaming(BODY)).toContainEqual(SENDS_OUT);
    expect(sliceWritesNaming(LENS)).toEqual([]);
  });

  it("checks out a reservation whose out-of-service asset was already sent out", async () => {
    // A full check-out of a booking that is already underway sends out what
    // is left; the out-of-service asset is not among it.
    resetBookingWorld(fake, {
      status: "ONGOING",
      assets: [drill(true), saw],
      slices: [{ assetId: DRILL, checkedOut: true }, { assetId: SAW }],
    });

    const error = await errorOf(() =>
      checkoutBooking({
        access: ADMIN,
        id: BOOKING_ID,
        organizationId: ORG,
        hints: HINTS,
        userId: USER,
        ...bookingWindow(),
      })
    );

    expect(error).toBeNull();
    expect(mobileOutOfServiceRefusalFrom(error)).toBeNull();
    // The saw was stamped as sent out; the drill keeps its first stamp.
    expect(sliceWritesNaming(SAW)).toContainEqual(SENDS_OUT);
    expect(sliceWritesNaming(DRILL)).toEqual([]);
  });
});

describe("the booking page judges a kit by its current members, as the server does", () => {
  /** The page's flag and the kit members its tooltip names. */
  async function pageVerdict(slices: World["slices"]) {
    const flags = await getBookingFlags({
      id: BOOKING_ID,
      organizationId: ORG,
      assetIds: slices.map((slice) => slice.assetId),
      ...bookingWindow("DRAFT"),
    });
    const members = await getOutOfServiceKitMembersStillToGoOut({
      bookingId: BOOKING_ID,
      organizationId: ORG,
    });
    return { flagged: flags.hasOutOfServiceAssets, members };
  }

  it("names a member that joined the kit without a slice on the booking, which Reserve refuses", async () => {
    // Lens is in Camera Kit but has no slice here: the kit gained it after it
    // was booked.
    const slices = [{ assetId: BODY, viaKit: true }];
    resetBookingWorld(fake, {
      status: "DRAFT",
      assets: [lens(true), body],
      slices,
    });

    expect(await pageVerdict(slices)).toEqual({
      flagged: true,
      members: [{ id: LENS, title: "Lens", kitName: KIT.name }],
    });
    const refusal = mobileOutOfServiceRefusalFrom(
      await errorOf(() =>
        reserveBooking({
          access: ADMIN,
          id: BOOKING_ID,
          organizationId: ORG,
          hints: HINTS,
          alertsOrgOnReservation: false,
          actorApprovalSetting: null,
          tags: [],
          userId: USER,
          name: "Shoot",
          custodianTeamMemberId: "tm-1",
          ...bookingWindow("DRAFT"),
        })
      )
    );
    expect(refusal).toMatchObject({
      message: SENTENCES.reserveKit,
      outOfServiceKitIds: [KIT.id],
      outOfServiceAssetIds: [LENS],
    });
  });

  it("ignores an archived member", async () => {
    const slices = [{ assetId: BODY, viaKit: true }];
    resetBookingWorld(fake, {
      status: "DRAFT",
      assets: [{ ...lens(true), archived: true }, body],
      slices,
    });

    expect(await pageVerdict(slices)).toEqual({ flagged: false, members: [] });
  });

  it("ignores a member this booking already sent out", async () => {
    const slices = [
      { assetId: LENS, viaKit: true, checkedOut: true },
      { assetId: BODY, viaKit: true },
    ];
    resetBookingWorld(fake, {
      status: "ONGOING",
      assets: [lens(true), body],
      slices,
    });

    expect(await pageVerdict(slices)).toEqual({ flagged: false, members: [] });
  });
});

describe("a reservation judges what the booking holds when it locks it", () => {
  it("refuses an out-of-service asset added to the draft after the reservation read it", async () => {
    // The reservation reads the draft with the saw alone; the drill is added
    // before the reservation's transaction locks the booking, and has been
    // taken out of service since. The guard reads the slices under the lock.
    resetBookingWorld(fake, {
      status: "DRAFT",
      assets: [drill(true), saw],
      slices: [{ assetId: SAW }],
    });
    const read = fake.read;
    let drillAdded = false;
    fake.read = (model, method, args) => {
      const answer = read(model, method, args);
      if (!drillAdded && model === "booking" && method.startsWith("find")) {
        drillAdded = true;
        fake.world = {
          ...fake.world,
          slices: [...fake.world.slices, { assetId: DRILL }],
        };
      }
      return answer;
    };
    onTestFinished(() => {
      fake.read = read;
    });

    const refusal = mobileOutOfServiceRefusalFrom(
      await errorOf(() =>
        reserveBooking({
          access: ADMIN,
          id: BOOKING_ID,
          organizationId: ORG,
          hints: HINTS,
          alertsOrgOnReservation: false,
          actorApprovalSetting: null,
          tags: [],
          userId: USER,
          name: "Shoot",
          custodianTeamMemberId: "tm-1",
          ...bookingWindow("DRAFT"),
        })
      )
    );

    expect(refusal).toMatchObject({ outOfServiceAssetIds: [DRILL] });
    expect(committedWrites(fake)).toEqual([]);
  });

  it("fulfil-and-check-out locks a slice added after its read in its first asset pass, then refuses it", async () => {
    // The fulfil reads the reservation empty (its `findUniqueOrThrow`); the
    // drill is added before its transaction locks the booking. The
    // departures are read under the booking lock, so the drill's row is
    // locked with the others, in the one sorted pass. The guards before the
    // transaction never judged the drill, so the check-out is then refused
    // with nothing written.
    resetBookingWorld(fake, {
      status: "RESERVED",
      assets: [drill(false), saw],
      slices: [],
    });
    const read = fake.read;
    let drillAdded = false;
    fake.read = (model, method, args) => {
      const answer = read(model, method, args);
      if (
        !drillAdded &&
        model === "booking" &&
        method === "findUniqueOrThrow"
      ) {
        drillAdded = true;
        fake.world = {
          ...fake.world,
          slices: [...fake.world.slices, { assetId: DRILL }],
        };
      }
      return answer;
    };
    onTestFinished(() => {
      fake.read = read;
    });

    const error = await errorOf(() =>
      fulfilAndCheckOut({
        access: ADMIN,
        bookingId: BOOKING_ID,
        organizationId: ORG,
        userId: USER,
        assetIds: [SAW],
        hints: HINTS,
        requireExplicitCheckout: false,
      })
    );

    expect(error).toMatchObject({
      status: 400,
      message:
        "The booking changed while you were checking it out. Reload it and try again.",
    });
    expect(committedWrites(fake)).toEqual([]);
    const firstAssetLock = fake.log.find(
      (call, index) =>
        call.model === "$raw" &&
        rawText(call.args).includes('FROM "Asset"') &&
        /FOR UPDATE/.test(rawText(call.args)) &&
        transactionOf(fake.log, index) > 0
    );
    expect(firstAssetLock && rawValues(firstAssetLock)).toEqual(
      expect.arrayContaining([DRILL, SAW])
    );
  });
});

describe("the booking fake", () => {
  it("answers the kit guard's sent-out exception for the booking it names only", async () => {
    // Lens went out on this booking and was taken out of service since. Its
    // stamped slice exempts it when the guard asks about this booking, and
    // never when it asks about another one, so a guard passing the wrong
    // booking id is refused here as it would be by the database.
    resetBookingWorld(fake, {
      status: "ONGOING",
      assets: [lens(true)],
      slices: [{ assetId: LENS, viaKit: true, checkedOut: true }],
    });
    const { db } = await import("~/database/db.server");
    const outOfServiceUnlessSentOutOn = async (bookingId: string) =>
      (
        await db.asset.findMany({
          where: {
            id: { in: [LENS] },
            outOfServiceAt: { not: null },
            bookingAssets: {
              none: { bookingId, checkedOutAt: { not: null } },
            },
          },
        })
      ).map((asset) => asset.id);

    expect(await outOfServiceUnlessSentOutOn(BOOKING_ID)).toEqual([]);
    expect(await outOfServiceUnlessSentOutOn("booking-other")).toEqual([LENS]);
  });

  /**
   * The control for every "in the transaction that holds the locks" check
   * here: a transaction's callback gets a client of its own, and a call
   * through the root client while it is open runs outside it, on another
   * connection, and survives its rollback.
   */
  it("tells a call through the transaction's client from one through the root client", async () => {
    resetBookingWorld(fake, { status: "DRAFT", assets: [saw], slices: [] });
    const { db } = await import("~/database/db.server");
    const refused = new Error("refused");

    await expect(
      db.$transaction(async (tx) => {
        await tx.asset.update({
          where: { id: SAW, organizationId: ORG },
          data: { title: "Through the transaction" },
        });
        await db.asset.update({
          where: { id: SAW, organizationId: ORG },
          data: { title: "Through the root client" },
        });
        throw refused;
      })
    ).rejects.toBe(refused);

    const begin = fake.log.findIndex(
      (call) => call.model === "$transaction" && call.method === "begin"
    );
    const transaction = transactionOf(fake.log, begin);
    expect(transaction).toBeGreaterThan(0);
    // The transaction's write carried its id and was rolled back with it.
    expect(fake.rolledBack).toEqual([
      expect.objectContaining({
        model: "asset",
        args: expect.objectContaining({
          data: { title: "Through the transaction" },
        }),
        txId: transaction,
      }),
    ]);
    // The root client's write carried none and committed on its own.
    const committed = committedWrites(fake);
    expect(committed).toEqual([
      expect.objectContaining({
        model: "asset",
        args: expect.objectContaining({
          data: { title: "Through the root client" },
        }),
      }),
    ]);
    expect(transactionOf(fake.log, fake.log.indexOf(committed[0]))).toBe(-1);
  });

  it("keeps a slice the root client created when the open transaction rolls back", async () => {
    resetBookingWorld(fake, {
      status: "DRAFT",
      assets: [saw, lens(false)],
      slices: [],
    });
    const { db } = await import("~/database/db.server");
    const refused = new Error("refused");
    const addSlice = (assetId: string) => ({
      where: { id: BOOKING_ID, organizationId: ORG },
      data: { bookingAssets: { create: [{ assetId, assetKitId: null }] } },
    });

    await expect(
      db.$transaction(async (tx) => {
        await tx.booking.update(addSlice(LENS));
        await db.booking.update(addSlice(SAW));
        throw refused;
      })
    ).rejects.toBe(refused);

    // The transaction's slice went with it; the root client's stayed.
    expect(fake.world.slices.map((slice) => slice.assetId)).toEqual([SAW]);
  });
});

describe("lock order", () => {
  /** The tables the transaction row-locked, in the order it locked them. */
  // A lock taken again on a row the transaction already holds (the draft
  // re-check after the status lock on the booking) waits on nothing, so it is
  // folded into the one before it: the order is about new locks.
  const lockedTables = () =>
    fake.log
      .filter(
        (call) => call.model === "$raw" && /FOR UPDATE/.test(rawText(call.args))
      )
      .map((call) => /FROM "(\w+)"/.exec(rawText(call.args))?.[1])
      .filter((table, index, tables) => table !== tables[index - 1]);

  it("a partial check-out of a kit locks the kit row before its members' asset rows", async () => {
    // Kit row first, then asset rows: the order a kit's membership change and
    // its custody assign take, so none of them deadlocks against another.
    resetBookingWorld(fake, {
      status: "ONGOING",
      assets: [lens(false), body, saw],
      slices: [
        { assetId: LENS, viaKit: true },
        { assetId: BODY, viaKit: true },
        { assetId: SAW, checkedOut: true },
      ],
    });

    const error = await errorOf(() =>
      partialCheckoutBooking({
        access: ADMIN,
        id: BOOKING_ID,
        organizationId: ORG,
        assetIds: [LENS, BODY],
        userId: USER,
        hints: HINTS,
      })
    );

    expect(error).toBeNull();
    expect(lockedTables().slice(0, 3)).toEqual(["Booking", "Kit", "Asset"]);
  });

  // Inserting a kit's slices checks their kit foreign key, which waits on a
  // kit row lock. Taken after the asset rows, that wait would invert the order
  // a kit membership change and a check-out take, and deadlock against them.
  it.each([
    {
      name: "createBooking",
      expected: ["Kit", "Asset"],
      run: async () =>
        createBooking({
          booking: newBooking(),
          assetIds: [],
          kitSlices: await kitSlices(),
          hints: HINTS,
        }),
    },
    {
      name: "updateBookingAssets",
      expected: ["Booking", "Kit", "Asset"],
      run: async () =>
        updateBookingAssets({
          id: BOOKING_ID,
          organizationId: ORG,
          assetIds: [],
          kitIds: [KIT.id],
          kitSlices: await kitSlices(),
          userId: USER,
          access: ADMIN,
        }),
    },
    {
      name: "addScannedAssetsToBooking",
      expected: ["Booking", "Kit", "Asset"],
      run: async () =>
        addScannedAssetsToBooking({
          assetIds: [],
          kitIds: [KIT.id],
          kitSlices: await kitSlices(),
          bookingId: BOOKING_ID,
          organizationId: ORG,
          userId: USER,
          access: ADMIN,
        }),
    },
  ])(
    "$name adding a kit locks the kit row before its members' asset rows",
    async ({ expected, run }) => {
      resetBookingWorld(fake, {
        status: "DRAFT",
        assets: [lens(false), body],
        slices: [],
      });

      const error = await errorOf(run);

      expect(error).toBeNull();
      expect(lockedTables().slice(0, expected.length)).toEqual(expected);
    }
  );
});

describe("a kit member with no slice on the booking is locked before the kit guard reads it", () => {
  /** Whether `call` is a `FOR UPDATE` on `table`. */
  const isLockOn = (call: DbCall, table: string) =>
    call.model === "$raw" &&
    rawText(call.args).includes(`FROM "${table}"`) &&
    /FOR UPDATE/.test(rawText(call.args));

  /**
   * Log positions of the kit guard's reads (a kit's out-of-service members)
   * made inside a transaction. A preflight read through the root client
   * decides nothing: the guard asks again under the locks.
   */
  function kitGuardReadsInTransactions(): number[] {
    return fake.log.flatMap((call, index) => {
      const where = (call.args as { where?: Record<string, unknown> })?.where;
      const some = (where?.assetKits as { some?: { asset?: unknown } })?.some;
      const isGuardRead =
        call.model === "kit" &&
        call.method === "findMany" &&
        Boolean(
          (some?.asset as { outOfServiceAt?: unknown } | undefined)
            ?.outOfServiceAt
        );
      return isGuardRead && transactionOf(fake.log, index) > 0 ? [index] : [];
    });
  }

  /**
   * The ids of `memberIds` the asset row locks taken before `read` do not
   * cover, counting only the locks of `read`'s own transaction: a lock taken
   * in a transaction that has committed holds nothing.
   */
  function unlockedAt(read: number, memberIds: string[]): string[] {
    const transaction = transactionOf(fake.log, read);
    const locked = new Set(
      fake.log
        .slice(0, read)
        .filter(
          (call, index) =>
            isLockOn(call, "Asset") &&
            transactionOf(fake.log, index) === transaction
        )
        .flatMap(rawValues)
    );
    return memberIds.filter((id) => !locked.has(id));
  }

  /**
   * Log positions of every write that starts something, wherever it falls: a
   * booking moved to RESERVED or ONGOING, an asset marked checked out, or a
   * slice stamped as sent out.
   */
  function startWrites(): number[] {
    return fake.log.flatMap((call, index) => {
      if (!call.method.startsWith("update")) return [];
      const data = (call.args as { data?: Record<string, unknown> })?.data;
      switch (call.model) {
        case "booking":
          return data?.status === "RESERVED" || data?.status === "ONGOING"
            ? [index]
            : [];
        case "asset":
          return data?.status === "CHECKED_OUT" ? [index] : [];
        case "bookingAsset":
          return data?.checkedOutAt !== undefined ? [index] : [];
        default:
          return [];
      }
    });
  }

  // Lens is in Camera Kit but has no slice here: it joined the kit after the
  // booking took the kit. The kit guard reads every current member, Lens
  // included; a take-out of Lens must wait for the start, or commit before it.
  const ROWS = [
    {
      name: "reserveBooking",
      // The status write.
      startWrites: ["booking"],
      world: (): World => ({
        status: "DRAFT",
        assets: [lens(false), body],
        slices: [{ assetId: BODY, viaKit: true }],
      }),
      run: () =>
        reserveBooking({
          access: ADMIN,
          id: BOOKING_ID,
          organizationId: ORG,
          hints: HINTS,
          alertsOrgOnReservation: false,
          actorApprovalSetting: null,
          tags: [],
          userId: USER,
          name: "Shoot",
          custodianTeamMemberId: "tm-1",
          ...bookingWindow("DRAFT"),
        }),
    },
    {
      name: "checkoutBooking (full check-out)",
      // The status write, the asset marked out and the departing slice.
      startWrites: ["asset", "booking", "bookingAsset"],
      world: (): World => ({
        status: "RESERVED",
        assets: [lens(false), body],
        slices: [{ assetId: BODY, viaKit: true }],
      }),
      run: () =>
        checkoutBooking({
          access: ADMIN,
          id: BOOKING_ID,
          organizationId: ORG,
          hints: HINTS,
          userId: USER,
          ...bookingWindow(),
        }),
    },
    {
      name: "partialCheckoutBooking (partial check-out)",
      // The asset marked out and the departing slice; the booking is out
      // already.
      startWrites: ["asset", "bookingAsset"],
      world: (): World => ({
        status: "ONGOING",
        assets: [lens(false), body, saw],
        slices: [
          { assetId: BODY, viaKit: true },
          { assetId: SAW, checkedOut: true },
        ],
      }),
      run: () =>
        partialCheckoutBooking({
          access: ADMIN,
          id: BOOKING_ID,
          organizationId: ORG,
          assetIds: [BODY],
          userId: USER,
          hints: HINTS,
        }),
    },
  ];

  it.each(ROWS)(
    "$name: the member's row is locked, after the kit row, before the kit guard reads",
    async (row) => {
      resetBookingWorld(fake, row.world());

      const error = await errorOf(row.run);

      expect(error).toBeNull();
      // The decisive read: the first the guard makes under the locks. Every
      // read it makes there finds both members' rows locked.
      const reads = kitGuardReadsInTransactions();
      expect(reads.length).toBeGreaterThan(0);
      const [read] = reads;
      for (const guardRead of reads) {
        expect(unlockedAt(guardRead, [LENS, BODY])).toEqual([]);
      }
      // Kit row, then the member's asset row: the order every kit path takes.
      const kitLock = fake.log.findIndex((call) => isLockOn(call, "Kit"));
      const lensLock = fake.log.findIndex(
        (call) => isLockOn(call, "Asset") && rawValues(call).includes(LENS)
      );
      expect(kitLock).toBeGreaterThan(-1);
      expect(kitLock).toBeLessThan(lensLock);
      // The locks, the decisive read and every write that starts the booking
      // share one transaction, and every start comes after that read: a
      // start written before it, or outside the transaction holding the
      // locks, would go out without the check.
      const transaction = transactionOf(fake.log, read);
      expect(transactionOf(fake.log, kitLock)).toBe(transaction);
      expect(transactionOf(fake.log, lensLock)).toBe(transaction);
      const starts = startWrites();
      expect(starts.map((index) => fake.log[index].model).sort()).toEqual(
        row.startWrites
      );
      for (const start of starts) {
        expect(start).toBeGreaterThan(read);
        expect(transactionOf(fake.log, start)).toBe(transaction);
      }
    }
  );

  it.each(ROWS)(
    "$name: refuses the kit when that member is out of service",
    async (row) => {
      const world = row.world();
      resetBookingWorld(fake, {
        ...world,
        assets: world.assets.map((asset) =>
          asset.id === LENS ? lens(true) : asset
        ),
      });

      const refusal = mobileOutOfServiceRefusalFrom(await errorOf(row.run));

      expect(refusal).toMatchObject({
        outOfServiceKitIds: [KIT.id],
        outOfServiceAssetIds: [LENS],
      });
      expect(committedWrites(fake)).toEqual([]);
    }
  );
});

/** Calls a phone route and returns its status and parsed body. */
async function callMobile(
  action: (args: ActionFunctionArgs) => Promise<unknown>,
  path: string,
  body: Record<string, unknown>
) {
  const response = (await action({
    context: {},
    params: {},
    request: new Request(`http://localhost/api/mobile/${path}?orgId=${ORG}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  } as unknown as ActionFunctionArgs)) as Response;
  return { status: response.status, body: await response.json() };
}

/** A local date-time string, as the phone's create form sends it. */
const localDateTime = (date: Date) => date.toISOString().slice(0, 16);

/** The phone routes: the envelope an app build reads. */
const MOBILE_ROWS = [
  {
    name: "POST /api/mobile/bookings/create",
    world: (): World => ({
      status: "DRAFT",
      assets: [drill(true)],
      slices: [],
    }),
    send: () =>
      callMobile(mobileCreate, "bookings/create", {
        name: "Shoot",
        custodianTeamMemberId: "tm-1",
        startDate: localDateTime(bookingWindow("DRAFT").from),
        endDate: localDateTime(bookingWindow("DRAFT").to),
        timeZone: "UTC",
        assetIds: [DRILL],
      }),
    message: SENTENCES.addOne,
  },
  {
    name: "POST /api/mobile/bookings/fulfil-and-checkout",
    world: (): World => ({
      status: "RESERVED",
      assets: [drill(true), saw],
      slices: [{ assetId: DRILL }],
    }),
    send: () =>
      callMobile(mobileFulfilAndCheckout, "bookings/fulfil-and-checkout", {
        bookingId: BOOKING_ID,
        assetIds: [SAW],
        timeZone: "UTC",
      }),
    message: SENTENCES.checkout,
  },
  {
    name: "POST /api/mobile/bookings/add-scanned-assets",
    world: (): World => ({
      status: "DRAFT",
      assets: [drill(true)],
      slices: [],
    }),
    send: () =>
      callMobile(mobileAddScannedAssets, "bookings/add-scanned-assets", {
        bookingId: BOOKING_ID,
        assetIds: [DRILL],
      }),
    message: SENTENCES.addFromList,
  },
  {
    name: "POST /api/mobile/bookings/reserve",
    world: (): World => ({
      status: "DRAFT",
      assets: [drill(true), saw],
      slices: [{ assetId: DRILL }, { assetId: SAW }],
    }),
    send: () =>
      callMobile(mobileReserve, "bookings/reserve", {
        bookingId: BOOKING_ID,
        timeZone: "UTC",
      }),
    message: SENTENCES.reserve,
  },
  {
    name: "POST /api/mobile/bookings/checkout",
    world: (): World => ({
      status: "RESERVED",
      assets: [drill(true), saw],
      slices: [{ assetId: DRILL }, { assetId: SAW }],
    }),
    send: () =>
      callMobile(mobileCheckout, "bookings/checkout", {
        bookingId: BOOKING_ID,
        timeZone: "UTC",
      }),
    message: SENTENCES.checkout,
  },
  {
    name: "POST /api/mobile/bookings/partial-checkout",
    world: (): World => ({
      status: "ONGOING",
      assets: [drill(true), saw],
      slices: [{ assetId: DRILL }, { assetId: SAW, checkedOut: true }],
    }),
    send: () =>
      callMobile(mobilePartialCheckout, "bookings/partial-checkout", {
        bookingId: BOOKING_ID,
        assetIds: [DRILL],
        timeZone: "UTC",
      }),
    message: SENTENCES.checkout,
  },
];

describe.each(MOBILE_ROWS)("$name", (row) => {
  it("answers 400 with the sentence, the reason and the refused ids", async () => {
    resetBookingWorld(fake, row.world());

    const { status, body: responseBody } = await row.send();

    expect(status).toBe(400);
    expect(responseBody).toEqual({
      error: {
        message: row.message,
        reason: "out-of-service",
        outOfServiceAssetIds: [DRILL],
      },
    });
    expect(committedWrites(fake)).toEqual([]);
  });
});
