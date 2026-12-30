/**
 * Updates source service: in feed mode, what a member sees, how unread is
 * counted and which read rows may be written; in database mode, that every
 * function hands off to the existing `Update` service.
 *
 * @see {@link file://./source.server.ts}
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "~/config/shelf.config";
import type { UpdatesSource } from "~/config/types";
import { db } from "~/database/db.server";
import { getFeedUpdates } from "./feed.server";
import {
  getUnreadCountForUser,
  getUpdatesForUser,
  markAllUpdatesAsRead,
  markUpdateAsRead,
  trackUpdateClick,
  trackUpdateView,
} from "./service.server";
import {
  countUnreadUpdatesForUser,
  getUpdatesSource,
  listUpdatesForUser,
  markAllUpdatesReadForUser,
  markUpdateReadForUser,
  trackUpdateClickForSource,
  trackUpdateViewsForSource,
} from "./source.server";
import type { FeedUpdate } from "./types";

// @vitest-environment node

// why: no database in unit tests; read rows are the input these cases vary.
vi.mock("~/database/db.server", () => ({
  db: {
    userFeedUpdateRead: {
      findMany: vi.fn(),
      upsert: vi.fn(),
      createMany: vi.fn(),
    },
  },
}));

// why: the feed is a network read, pinned in its own test.
vi.mock("./feed.server", () => ({ getFeedUpdates: vi.fn() }));

// why: database mode delegates to the existing service, asserted by call.
vi.mock("./service.server", () => ({
  getUpdatesForUser: vi.fn(),
  getUnreadCountForUser: vi.fn(),
  markUpdateAsRead: vi.fn(),
  markAllUpdatesAsRead: vi.fn(),
  trackUpdateClick: vi.fn(),
  trackUpdateView: vi.fn(),
}));

const originalSource = config.updates.source;

/** Switches the active source for one test; restored in `afterEach`. */
function useSource(source: UpdatesSource) {
  config.updates.source = source;
}

/** A feed item with overridable fields. */
function feedItem(overrides: Partial<FeedUpdate> = {}): FeedUpdate {
  return {
    id: "https://example.com/updates/item",
    title: "Item",
    markdown: "Body",
    url: null,
    imageUrl: null,
    publishDate: new Date("2026-12-01T00:00:00Z"),
    targetRoles: [],
    ...overrides,
  };
}

const older = feedItem({
  id: "https://example.com/updates/older",
  title: "Older",
  publishDate: new Date("2026-11-01T00:00:00Z"),
});
const newer = feedItem({
  id: "https://example.com/updates/newer",
  title: "Newer",
  url: "https://example.com/learn",
  imageUrl: "https://example.com/image.png",
  publishDate: new Date("2026-12-01T00:00:00Z"),
});
const adminsOnly = feedItem({
  id: "https://example.com/updates/admins",
  title: "Admins only",
  publishDate: new Date("2026-12-15T00:00:00Z"),
  targetRoles: ["ADMIN", "OWNER"],
});

/** Makes `findMany` return read rows for these feed item ids. */
function readRows(...feedItemIds: string[]) {
  vi.mocked(db.userFeedUpdateRead.findMany).mockResolvedValue(
    feedItemIds.map((feedItemId) => ({ feedItemId })) as never
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  // The config picks the source unless a test sets the override itself, so an
  // UPDATES_SOURCE inherited from the shell never changes these results.
  vi.stubEnv("UPDATES_SOURCE", undefined);
  vi.mocked(getFeedUpdates).mockResolvedValue([older, newer, adminsOnly]);
  readRows();
});

afterEach(() => {
  config.updates.source = originalSource;
  vi.unstubAllEnvs();
});

describe("getUpdatesSource", () => {
  it("follows the config when UPDATES_SOURCE is unset", () => {
    useSource("feed");
    expect(getUpdatesSource()).toBe("feed");
    useSource("database");
    expect(getUpdatesSource()).toBe("database");
  });

  it("picks the database when UPDATES_SOURCE=database, whatever the config says", () => {
    useSource("feed");
    vi.stubEnv("UPDATES_SOURCE", "database");
    expect(getUpdatesSource()).toBe("database");
  });

  it("ignores any other UPDATES_SOURCE value", () => {
    useSource("feed");
    vi.stubEnv("UPDATES_SOURCE", "Database ");
    expect(getUpdatesSource()).toBe("feed");
  });

  it("routes reads to the database when the env overrides a feed config", async () => {
    useSource("feed");
    vi.stubEnv("UPDATES_SOURCE", "database");
    await countUnreadUpdatesForUser({ userId: "user-1", userRole: "BASE" });
    expect(getFeedUpdates).not.toHaveBeenCalled();
  });
});

describe("feed source", () => {
  beforeEach(() => useSource("feed"));

  it("lists items the role can see, newest first, with isRead from read rows and showTime false", async () => {
    readRows(older.id);

    const items = await listUpdatesForUser({
      userId: "user-1",
      userRole: "BASE",
    });

    expect(items).toEqual([
      {
        id: newer.id,
        title: "Newer",
        content: "Body",
        url: "https://example.com/learn",
        imageUrl: "https://example.com/image.png",
        publishDate: newer.publishDate,
        isRead: false,
        showTime: false,
      },
      {
        id: older.id,
        title: "Older",
        content: "Body",
        url: null,
        imageUrl: null,
        publishDate: older.publishDate,
        isRead: true,
        showTime: false,
      },
    ]);
    // Read rows are only looked up for the ids the member can see.
    expect(db.userFeedUpdateRead.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "user-1", feedItemId: { in: [newer.id, older.id] } },
      })
    );
  });

  it("unread count ignores read rows for ids no longer in the feed", async () => {
    // The query is scoped to visible ids; a row for a removed item would not
    // come back, so only `older` counts as read.
    readRows(older.id);

    const count = await countUnreadUpdatesForUser({
      userId: "user-1",
      userRole: "ADMIN",
    });

    expect(count).toBe(2);
    expect(db.userFeedUpdateRead.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: "user-1",
          feedItemId: { in: [adminsOnly.id, newer.id, older.id] },
        },
      })
    );
  });

  it("markUpdateRead upserts a visible id", async () => {
    await markUpdateReadForUser({
      userId: "user-1",
      userRole: "BASE",
      updateId: newer.id,
    });

    expect(db.userFeedUpdateRead.upsert).toHaveBeenCalledWith({
      where: { userId_feedItemId: { userId: "user-1", feedItemId: newer.id } },
      create: { userId: "user-1", feedItemId: newer.id },
      update: { readAt: expect.any(Date) },
    });
  });

  it("ignores ids not in the feed", async () => {
    await markUpdateReadForUser({
      userId: "user-1",
      userRole: "ADMIN",
      updateId: "https://example.com/updates/forged",
    });

    expect(db.userFeedUpdateRead.upsert).not.toHaveBeenCalled();
  });

  it("ignores an id hidden from the role", async () => {
    await markUpdateReadForUser({
      userId: "user-1",
      userRole: "BASE",
      updateId: adminsOnly.id,
    });

    expect(db.userFeedUpdateRead.upsert).not.toHaveBeenCalled();
  });

  it("markAll uses skipDuplicates and only the role's unread ids", async () => {
    readRows(older.id);

    await markAllUpdatesReadForUser({ userId: "user-1", userRole: "BASE" });

    expect(db.userFeedUpdateRead.createMany).toHaveBeenCalledWith({
      data: [{ userId: "user-1", feedItemId: newer.id }],
      skipDuplicates: true,
    });
  });

  it("markAll writes nothing when every visible id is already read", async () => {
    readRows(newer.id, older.id);

    await markAllUpdatesReadForUser({ userId: "user-1", userRole: "BASE" });

    expect(db.userFeedUpdateRead.createMany).not.toHaveBeenCalled();
  });

  it("an empty feed lists nothing, counts 0 and never queries read rows", async () => {
    vi.mocked(getFeedUpdates).mockResolvedValue([]);
    const member = { userId: "user-1", userRole: "BASE" } as const;

    expect(await listUpdatesForUser(member)).toEqual([]);
    expect(await countUnreadUpdatesForUser(member)).toBe(0);
    expect(db.userFeedUpdateRead.findMany).not.toHaveBeenCalled();
  });

  it("unread count for a BASE member skips items aimed only at admins and owners", async () => {
    const count = await countUnreadUpdatesForUser({
      userId: "user-1",
      userRole: "BASE",
    });

    expect(count).toBe(2);
    expect(db.userFeedUpdateRead.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "user-1", feedItemId: { in: [newer.id, older.id] } },
      })
    );
  });

  it("the unread count never waits for the feed, while the list does", async () => {
    const member = { userId: "user-1", userRole: "BASE" } as const;

    await countUnreadUpdatesForUser(member);
    expect(getFeedUpdates).toHaveBeenLastCalledWith({
      waitForFirstFetch: false,
    });

    await listUpdatesForUser(member);
    expect(getFeedUpdates).toHaveBeenLastCalledWith({
      waitForFirstFetch: true,
    });
  });

  it("tracking intents do nothing", async () => {
    await trackUpdateClickForSource(newer.id);
    await trackUpdateViewsForSource([newer.id, older.id]);

    expect(trackUpdateClick).not.toHaveBeenCalled();
    expect(trackUpdateView).not.toHaveBeenCalled();
  });
});

describe("database source", () => {
  beforeEach(() => useSource("database"));

  it("each function delegates to the existing service", async () => {
    const publishDate = new Date("2026-12-01T10:30:00Z");
    vi.mocked(getUpdatesForUser).mockResolvedValue([
      {
        id: "update-1",
        title: "Title",
        content: "Body",
        url: null,
        imageUrl: null,
        publishDate,
        userReads: [{ id: "read-1" }],
      },
    ] as never);
    vi.mocked(getUnreadCountForUser).mockResolvedValue(3);
    const member = { userId: "user-1", userRole: "BASE" } as const;

    expect(await listUpdatesForUser(member)).toEqual([
      {
        id: "update-1",
        title: "Title",
        content: "Body",
        url: null,
        imageUrl: null,
        publishDate,
        isRead: true,
        showTime: true,
      },
    ]);
    expect(getUpdatesForUser).toHaveBeenCalledWith(member);

    expect(await countUnreadUpdatesForUser(member)).toBe(3);
    expect(getUnreadCountForUser).toHaveBeenCalledWith(member);

    await markUpdateReadForUser({ ...member, updateId: "update-1" });
    expect(markUpdateAsRead).toHaveBeenCalledWith({
      updateId: "update-1",
      userId: "user-1",
    });

    await markAllUpdatesReadForUser(member);
    expect(markAllUpdatesAsRead).toHaveBeenCalledWith(member);

    await trackUpdateClickForSource("update-1");
    expect(trackUpdateClick).toHaveBeenCalledWith({ updateId: "update-1" });

    await trackUpdateViewsForSource(["update-1", "update-2"]);
    expect(trackUpdateView).toHaveBeenCalledWith({ updateId: "update-1" });
    expect(trackUpdateView).toHaveBeenCalledWith({ updateId: "update-2" });

    // Database mode never reads the feed or the feed read table.
    expect(getFeedUpdates).not.toHaveBeenCalled();
    expect(db.userFeedUpdateRead.findMany).not.toHaveBeenCalled();
  });
});
