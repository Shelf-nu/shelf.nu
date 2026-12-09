/**
 * Tests for reading a person's push switches.
 *
 * @see {@link file://./preferences.server.ts}
 */
import { pushDb, resetPushStore } from "@helpers/in-memory-push-db";
import {
  filterRecipientsByPreference,
  getNotificationPreferences,
} from "./preferences.server";
import { PUSH_CATEGORIES } from "./types";

// @vitest-environment node

// why: no database in unit tests; the in-memory store holds the preference rows
vi.mock("~/database/db.server", async () => ({
  db: (await import("@helpers/in-memory-push-db")).pushDb,
}));

beforeEach(() => {
  resetPushStore();
});

describe("getNotificationPreferences", () => {
  it("hands each caller its own copy of the defaults", async () => {
    const first = await getNotificationPreferences("user-1");
    first.bookings = false;

    const second = await getNotificationPreferences("user-2");

    expect(second).toEqual({
      pushEnabled: true,
      bookings: true,
      audits: true,
      stockAndReminders: true,
      mentions: true,
    });
  });
});

describe("filterRecipientsByPreference", () => {
  // A push of one category must not read another category's column: a build
  // deployed before a new column's migration would fail every push otherwise.
  it.each(PUSH_CATEGORIES)(
    "reads only the master switch and the %s column",
    async (category) => {
      const findMany = vi.spyOn(pushDb.notificationPreference, "findMany");

      await filterRecipientsByPreference({ userIds: ["user-1"], category });

      expect(findMany).toHaveBeenCalledWith({
        where: { userId: { in: ["user-1"] } },
        select: { userId: true, pushEnabled: true, [category]: true },
      });
      findMany.mockRestore();
    }
  );
});
