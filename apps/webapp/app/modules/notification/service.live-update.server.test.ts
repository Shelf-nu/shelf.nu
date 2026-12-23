/**
 * Tests that the notification service tells a person's open tabs when their
 * unread count changes after rows were marked read by id or by record.
 * Nothing is said when nothing changed. New rows are announced by
 * `announceMentions` (see `service.server.test.ts`).
 *
 * @see {@link file://./service.server.ts}
 * @see {@link file://./live-update.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import { publishNotificationsChanged } from "./live-update.server";
import {
  markNotificationsRead,
  markRecordNotificationsRead,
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
  QueueNames: {
    mentionQueue: "mention-queue",
    mentionEmailQueue: "mention-email-queue",
  },
  scheduler: { send: vi.fn(), insert: vi.fn() },
}));

// why: sending a push queues a pg-boss job, which is not under test here
vi.mock("../push/service.server", () => ({ sendPush: vi.fn() }));

// why: the publish goes to the cross-machine bus; what is published is
// asserted here, the delivery is tested on the stream route
vi.mock("./live-update.server", () => ({
  publishNotificationsChanged: vi.fn(),
  publishNotificationsChangedToMany: vi.fn(),
}));

// why: keep the expected "skipped" lines out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const ORG = "org-1";
const READER = "user-reader";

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
