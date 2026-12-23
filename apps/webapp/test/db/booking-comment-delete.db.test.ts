// @vitest-environment node
/**
 * Deleting a booking comment while a role fan-out is writing to it, against a
 * real database.
 *
 * Pins what only real row locks can show: the delete locks the comment's row
 * before it reads who has unread notifications about it, so a fan-out batch
 * that is still open when the delete starts makes the delete wait, and the
 * people that batch reached are told their count changed.
 *
 * Runs in the database tests job with the other `test/db` suites
 * (`pnpm webapp:test:db`, `TEST_DATABASE_URL` naming a `_test` database).
 *
 * @see {@link file://../../app/modules/booking-note/service.server.ts} `deleteBookingNote`
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setUpNotificationTestWorld } from "./notification-fixtures";
import type { NotificationTestWorld } from "./notification-fixtures";
// Types only: imported inside `beforeAll`, once the URL points at the
// real database.
import type * as BookingNoteService from "~/modules/booking-note/service.server";
import type * as Service from "~/modules/notification/service.server";

// why: the bus sends through Postgres LISTEN/NOTIFY to other machines; who
// the delete tells is the assertion
vi.mock("~/utils/emitter/notification-bus.server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishNotification: vi.fn(),
}));

// why: keep expected log lines out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

/** Waits `ms` milliseconds. */
const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("deleting a comment during a role fan-out (real database)", () => {
  let world: NotificationTestWorld;
  let bookingNotes: typeof BookingNoteService;
  let service: typeof Service;
  let publishNotification: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    world = await setUpNotificationTestWorld("delete");
    bookingNotes = await import("~/modules/booking-note/service.server");
    service = await import("~/modules/notification/service.server");
    publishNotification = vi.mocked(
      (await import("~/utils/emitter/notification-bus.server"))
        .publishNotification
    );
  }, 120_000);

  afterAll(async () => {
    await world?.cleanUp();
  }, 120_000);

  it("waits for an open fan-out batch, then tells the people it reached", async () => {
    const note = await world.createComment();
    publishNotification.mockClear();

    // A fan-out batch: it writes a Base user's mention and notification on
    // the comment and stays open until released.
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let wrote: () => void = () => {};
    const batchWrote = new Promise<void>((resolve) => {
      wrote = resolve;
    });
    const fanOutBatch = world.db.$transaction(
      async (tx) => {
        await service.createMentionNotifications(
          {
            organizationId: world.organizationId,
            authorUserId: world.users.author,
            mentionedUserIds: [world.users.base],
            note,
          },
          tx
        );
        wrote();
        await released;
      },
      { timeout: 20_000 }
    );
    await batchWrote;

    const deleting = bookingNotes.deleteBookingNote({
      id: note.bookingNoteId,
      bookingId: note.bookingId,
      userId: world.users.author,
      organizationId: world.organizationId,
    });
    // The delete is now waiting on the batch's lock on the comment.
    await wait(500);
    release();
    await fanOutBatch;
    await deleting;

    // Only the delete publishes here: the batch writes without announcing.
    const told = publishNotification.mock.calls
      .map(
        ([raw]) =>
          JSON.parse(String(raw)) as {
            recipientUserIds?: string[];
          }
      )
      .flatMap((payload) => payload.recipientUserIds ?? []);
    expect(told).toContain(world.users.base);
    expect(
      await world.db.notification.count({
        where: { mention: { bookingNoteId: note.bookingNoteId } },
      })
    ).toBe(0);
  }, 60_000);
});
