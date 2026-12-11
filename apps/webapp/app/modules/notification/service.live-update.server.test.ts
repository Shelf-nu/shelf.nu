/**
 * Tests that the notification service tells a person's open tabs when their
 * unread count changes: as soon as new rows are queued, after a delivery job
 * handled a row, and after rows were marked read by id or by record. Nothing is said when nothing changed.
 *
 * @see {@link file://./service.server.ts}
 * @see {@link file://./live-update.server.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_TOGGLES_OFF } from "@helpers/role-access";
import { db } from "~/database/db.server";
import { scheduler } from "~/utils/scheduler.server";
import { publishNotificationsChanged } from "./live-update.server";
import {
  deliverNotification,
  markNotificationsRead,
  markRecordNotificationsRead,
  queueNotifications,
} from "./service.server";

// @vitest-environment node

// why: no database in unit tests; each case sets what the queries return
vi.mock("~/database/db.server", () => ({
  db: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    notification: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    userOrganization: { findFirst: vi.fn(), findMany: vi.fn() },
    booking: { findFirst: vi.fn() },
    bookingNote: { findFirst: vi.fn() },
  },
}));

// why: pg-boss needs a live Postgres connection
vi.mock("~/utils/scheduler.server", () => ({
  QueueNames: { notificationQueue: "notification-queue" },
  scheduler: { send: vi.fn(), insert: vi.fn() },
}));

// why: sending a push queues a pg-boss job, which is not under test here
vi.mock("../push/service.server", () => ({ sendPush: vi.fn() }));

// why: the publish goes to the cross-machine bus; what is published is
// asserted here, the delivery is tested on the stream route
vi.mock("./live-update.server", () => ({
  publishNotificationsChanged: vi.fn(),
}));

// why: keep the expected "skipped" lines out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const ORG = "org-1";
const READER = "user-reader";
const AUTHOR = "user-author";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("marking read tells the reader's tabs", () => {
  it("publishes after rows were marked read by id", async () => {
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 1 });

    await markNotificationsRead({
      userId: READER,
      organizationId: ORG,
      notificationIds: ["n-1"],
    });

    expect(publishNotificationsChanged).toHaveBeenCalledWith({
      userId: READER,
      organizationId: ORG,
      reason: "read",
    });
  });

  it("publishes after a record's rows were marked read", async () => {
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 2 });

    await markRecordNotificationsRead({
      userId: READER,
      organizationId: ORG,
      record: { bookingId: "booking-1" },
    });

    expect(publishNotificationsChanged).toHaveBeenCalledWith({
      userId: READER,
      organizationId: ORG,
      reason: "read",
    });
  });

  it("publishes nothing when no row changed", async () => {
    vi.mocked(db.notification.updateMany).mockResolvedValue({ count: 0 });

    await markNotificationsRead({
      userId: READER,
      organizationId: ORG,
      notificationIds: ["someone-elses"],
    });
    await markRecordNotificationsRead({
      userId: READER,
      organizationId: ORG,
      record: { bookingId: "booking-1" },
    });

    expect(publishNotificationsChanged).not.toHaveBeenCalled();
  });
});

describe("delivery tells the recipient's tabs", () => {
  function arrange({ stamped }: { stamped: boolean }) {
    vi.mocked(db.notification.findUnique).mockResolvedValue({
      id: "n-1",
      organizationId: ORG,
      recipientUserId: READER,
      actorUserId: AUTHOR,
      createdAt: new Date(),
      deliveryCheckedAt: null,
      mention: {
        authorUserId: AUTHOR,
        bookingId: "booking-1",
        bookingNoteId: null,
      },
    } as never);
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue({
      roles: [OrganizationRoles.ADMIN],
      organization: ALL_TOGGLES_OFF,
      user: {
        notificationPreference: {
          pushEnabled: false,
          mentions: false,
          mentionEmails: false,
        },
      },
    } as never);
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      name: "ZZ Shoot day",
      status: "RESERVED",
      creatorId: AUTHOR,
      custodianUserId: null,
      custodianTeamMember: null,
    } as never);
    vi.mocked(db.notification.updateMany).mockResolvedValue({
      count: stamped ? 1 : 0,
    });
    vi.mocked(db.$transaction).mockImplementation(((
      fn: (tx: typeof db) => unknown
    ) => fn(db)) as never);
  }

  it("publishes once the job stamped the row", async () => {
    arrange({ stamped: true });

    await deliverNotification({ notificationId: "n-1" });

    expect(publishNotificationsChanged).toHaveBeenCalledWith({
      userId: READER,
      organizationId: ORG,
      reason: "updated",
    });
  });

  it("publishes nothing when another run already stamped it", async () => {
    arrange({ stamped: false });

    await deliverNotification({ notificationId: "n-1" });

    expect(publishNotificationsChanged).not.toHaveBeenCalled();
  });
});

describe("new rows tell their recipients' tabs at once", () => {
  it("publishes once per person and workspace after the rows are queued", async () => {
    vi.mocked(db.notification.findMany).mockResolvedValue([
      { recipientUserId: READER, organizationId: ORG },
      { recipientUserId: READER, organizationId: ORG },
      { recipientUserId: "user-other", organizationId: ORG },
    ] as never);

    await queueNotifications(["n-1", "n-2", "n-3"]);

    expect(publishNotificationsChanged).toHaveBeenCalledTimes(2);
    expect(publishNotificationsChanged).toHaveBeenCalledWith({
      userId: READER,
      organizationId: ORG,
      reason: "created",
    });
    expect(publishNotificationsChanged).toHaveBeenCalledWith({
      userId: "user-other",
      organizationId: ORG,
      reason: "created",
    });
  });

  it("publishes nothing when nothing was written", async () => {
    await queueNotifications([]);

    expect(db.notification.findMany).not.toHaveBeenCalled();
    expect(publishNotificationsChanged).not.toHaveBeenCalled();
  });

  it("reports every row handed to the queue", async () => {
    vi.mocked(db.notification.findMany).mockResolvedValue([] as never);
    vi.mocked(scheduler.insert).mockResolvedValue(undefined as never);

    await expect(queueNotifications(["n-1", "n-2", "n-3"])).resolves.toBe(3);
  });

  it("reports nothing queued when the queue write fails", async () => {
    vi.mocked(db.notification.findMany).mockResolvedValue([] as never);
    vi.mocked(scheduler.insert).mockRejectedValue(new Error("queue down"));

    await expect(queueNotifications(["n-1"])).resolves.toBe(0);
  });
});
