/**
 * Updates source service: the one entry point routes use for the in-app
 * Updates page, the sidebar dot and the "New" badges.
 *
 * `getUpdatesSource()` picks where updates come from, read on every call
 * (`UPDATES_SOURCE=database` in the environment, else `config.updates.source`):
 * - `"feed"`: the website's JSON Feed (`getFeedUpdates`), with read state in
 *   `UserFeedUpdateRead` keyed by the feed item id. View and click counters
 *   do not exist for feed items, so the tracking functions do nothing.
 * - `"database"`: the `Update` table, delegated unchanged to `service.server.ts`.
 *
 * Feed mode only ever writes read rows for ids the member can currently see,
 * so a stale tab or a forged id stores nothing.
 *
 * @see {@link file://./feed.server.ts} cached feed reader
 * @see {@link file://./service.server.ts} database source
 * @see {@link file://../../routes/api+/updates.tsx}
 */
import type { OrganizationRoles } from "@prisma/client";
import { config } from "~/config/shelf.config";
import type { UpdatesSource } from "~/config/types";
import { db } from "~/database/db.server";
import { announcementTargetsRole } from "./audience";
import { getFeedUpdates } from "./feed.server";
import {
  getUnreadCountForUser,
  getUpdatesForUser,
  markAllUpdatesAsRead,
  markUpdateAsRead,
  trackUpdateClick,
  trackUpdateView,
} from "./service.server";
import type { FeedUpdate, UpdateListItem } from "./types";

/** The member an update question is asked for. */
type UpdatesForUserArgs = {
  userId: string;
  /** The member's announcement role (`access.role`). */
  userRole: OrganizationRoles;
};

/**
 * Where the in-app updates come from on this instance. The
 * `UPDATES_SOURCE=database` environment variable picks the database, so a
 * self-hosted instance keeps its own announcements without a rebuild; any
 * other value, or none, falls back to `config.updates.source`. Read at call
 * time so tests and config edits take effect.
 *
 * Reads `process.env` directly: this module is server-only, and keeping the
 * variable out of `~/utils/env` keeps `shelf.config.ts` free of it.
 *
 * @returns The active source
 */
export function getUpdatesSource(): UpdatesSource {
  return process.env.UPDATES_SOURCE === "database"
    ? "database"
    : config.updates.source;
}

/** Whether the feed is the active source. */
function usesFeed(): boolean {
  return getUpdatesSource() === "feed";
}

/**
 * The feed items a role can see, newest first.
 *
 * @param userRole - The member's announcement role
 * @param waitForFirstFetch - Passed to `getFeedUpdates`; `false` on hot paths
 * @returns Visible feed items sorted by publish date, newest first
 */
async function visibleFeedUpdates(
  userRole: OrganizationRoles,
  waitForFirstFetch = true
): Promise<FeedUpdate[]> {
  const updates = await getFeedUpdates({ waitForFirstFetch });
  return updates
    .filter((update) => announcementTargetsRole(update.targetRoles, userRole))
    .sort((a, b) => b.publishDate.getTime() - a.publishDate.getTime());
}

/**
 * The ids among `feedItemIds` the user has already read.
 *
 * @param userId - The reader
 * @param feedItemIds - Feed item ids to check; only these are queried
 * @returns The read ids as a set
 */
async function readFeedItemIds(
  userId: string,
  feedItemIds: string[]
): Promise<Set<string>> {
  if (feedItemIds.length === 0) return new Set();
  const rows = await db.userFeedUpdateRead.findMany({
    where: { userId, feedItemId: { in: feedItemIds } },
    select: { feedItemId: true },
  });
  return new Set(rows.map((row) => row.feedItemId));
}

/**
 * The updates a member can see, newest first, with their read state.
 *
 * @param args - The member and their announcement role
 * @returns Updates in the shape the Updates page renders
 */
export async function listUpdatesForUser({
  userId,
  userRole,
}: UpdatesForUserArgs): Promise<UpdateListItem[]> {
  if (!usesFeed()) {
    const rows = await getUpdatesForUser({ userId, userRole });
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      content: row.content,
      url: row.url,
      imageUrl: row.imageUrl,
      publishDate: row.publishDate,
      isRead: row.userReads.length > 0,
      showTime: true,
    }));
  }

  const updates = await visibleFeedUpdates(userRole);
  const readIds = await readFeedItemIds(
    userId,
    updates.map((update) => update.id)
  );
  return updates.map((update) => ({
    id: update.id,
    title: update.title,
    content: update.markdown,
    url: update.url,
    imageUrl: update.imageUrl,
    publishDate: update.publishDate,
    isRead: readIds.has(update.id),
    // Feed items carry a date only (midnight UTC), so the time is meaningless.
    showTime: false,
  }));
}

/**
 * How many visible updates the member has not read. In feed mode, read rows
 * for items no longer in the feed never count.
 *
 * @param args - The member and their announcement role
 * @returns The unread count
 */
export async function countUnreadUpdatesForUser({
  userId,
  userRole,
}: UpdatesForUserArgs): Promise<number> {
  if (!usesFeed()) {
    return getUnreadCountForUser({ userId, userRole });
  }

  // The count runs in the layout loader on every page, so it never waits for
  // the website: a process with no copy yet reports 0 until the fetch lands.
  const ids = (await visibleFeedUpdates(userRole, false)).map(
    (update) => update.id
  );
  const readIds = await readFeedItemIds(userId, ids);
  return ids.length - readIds.size;
}

/**
 * Marks one update as read for the member. In feed mode an id the member
 * cannot currently see (not in the feed, or targeted at other roles) stores
 * nothing.
 *
 * @param args - The member, their announcement role and the update id
 */
export async function markUpdateReadForUser({
  userId,
  userRole,
  updateId,
}: UpdatesForUserArgs & { updateId: string }): Promise<void> {
  if (!usesFeed()) {
    await markUpdateAsRead({ updateId, userId });
    return;
  }

  const visible = await visibleFeedUpdates(userRole);
  if (!visible.some((update) => update.id === updateId)) return;

  await db.userFeedUpdateRead.upsert({
    where: { userId_feedItemId: { userId, feedItemId: updateId } },
    create: { userId, feedItemId: updateId },
    update: { readAt: new Date() },
  });
}

/**
 * Marks every visible update as read for the member. In feed mode the insert
 * skips duplicates, so two tabs doing this at once do not collide.
 *
 * @param args - The member and their announcement role
 */
export async function markAllUpdatesReadForUser({
  userId,
  userRole,
}: UpdatesForUserArgs): Promise<void> {
  if (!usesFeed()) {
    await markAllUpdatesAsRead({ userId, userRole });
    return;
  }

  const ids = (await visibleFeedUpdates(userRole)).map((update) => update.id);
  const readIds = await readFeedItemIds(userId, ids);
  const unreadIds = ids.filter((id) => !readIds.has(id));
  if (unreadIds.length === 0) return;

  await db.userFeedUpdateRead.createMany({
    data: unreadIds.map((feedItemId) => ({ userId, feedItemId })),
    skipDuplicates: true,
  });
}

/**
 * Counts a click on an update. Feed items have no click counter, so feed
 * mode does nothing.
 *
 * @param updateId - The clicked update
 */
export async function trackUpdateClickForSource(
  updateId: string
): Promise<void> {
  if (usesFeed()) return;
  await trackUpdateClick({ updateId });
}

/**
 * Counts a view of each update (the popover opened). Feed items have no view
 * counter, so feed mode does nothing.
 *
 * @param updateIds - The viewed updates
 */
export async function trackUpdateViewsForSource(
  updateIds: string[]
): Promise<void> {
  if (usesFeed()) return;
  await Promise.all(updateIds.map((updateId) => trackUpdateView({ updateId })));
}
