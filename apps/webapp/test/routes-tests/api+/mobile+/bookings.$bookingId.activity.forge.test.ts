/**
 * A comment written on the phone cannot forge a mention.
 *
 * Runs the real comment path, from the mobile route through
 * `createBookingComment` and `buildNoteContentWithMentions`, with only the
 * database and the member lookups standing in. The stored content is read
 * back as a Markdoc tree, the reading the renderer makes, so a tag that would
 * render as a mention is found however it was spelled.
 *
 * @see {@link file://./../../../../app/routes/api+/mobile+/bookings.$bookingId.activity.ts}
 * @see {@link file://./../../../../app/modules/booking-note/service.server.ts}
 */
import Markdoc from "@markdoc/markdoc";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs } from "@mocks/remix";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { mobileUserContext } from "@helpers/mobile-user-context";

import { db } from "~/database/db.server";
import type * as MobileAuthServer from "~/modules/api/mobile-auth.server";
import {
  getMobileUserContext,
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import {
  createMentionNotifications,
  getBookingMentionPickerUserIds,
} from "~/modules/notification/service.server";
import { action } from "~/routes/api+/mobile+/bookings.$bookingId.activity";

// @vitest-environment node

/** The note the comment path writes, as the database received it. */
const written: { content?: string } = {};

// why: no database in this suite. The booking lookups answer the test
// booking; the transaction hands the real service a client that records the
// note it writes.
vi.mock("~/database/db.server", () => {
  const booking = {
    findFirst: vi.fn().mockResolvedValue({
      id: "booking-1",
      status: "RESERVED",
      creatorId: "user-1",
      custodianUserId: "user-1",
      custodianTeamMember: null,
    }),
  };
  const bookingNote = {
    create: vi.fn((args: { data: { content: string } }) => {
      written.content = args.data.content;
      return Promise.resolve({ id: "note-1", ...args.data });
    }),
  };
  return {
    db: {
      booking,
      bookingNote,
      $transaction: vi.fn((fn: (tx: unknown) => unknown) =>
        fn({ booking, bookingNote })
      ),
    },
  };
});

// why: JWT validation, membership and the matrix lookup need a database.
vi.mock("~/modules/api/mobile-auth.server", async () => {
  const actual = await vi.importActual<typeof MobileAuthServer>(
    "~/modules/api/mobile-auth.server"
  );
  return {
    ...actual,
    requireMobileAuth: vi.fn(),
    requireOrganizationAccess: vi.fn(),
    requireMobilePermission: vi.fn(),
    assertMobileCanUseBookings: vi.fn(),
    getMobileUserContext: vi.fn(),
  };
});

// why: the member lookups read the database. The picker allows exactly one
// person, `user-2`; writing notifications and queueing jobs are recorded,
// not performed.
vi.mock("~/modules/notification/service.server", () => ({
  getMentionNames: vi.fn().mockResolvedValue({ "user-7": "ZZ Former" }),
  getBookingMentionPickerUserIds: vi.fn(),
  getBookingAdminsGroupUserIds: vi.fn().mockResolvedValue([]),
  createMentionNotifications: vi.fn().mockResolvedValue([]),
  queueNotifications: vi.fn().mockResolvedValue(undefined),
}));

/** Posts a comment body to the mobile activity route. */
async function post(body: { content: string; mentions?: string[] }) {
  const response = await action(
    createActionArgs({
      request: new Request(
        "http://localhost/api/mobile/bookings/booking-1/activity?orgId=org-1",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      ),
      params: { bookingId: "booking-1" },
    })
  );
  assertIsDataWithResponseInit(response);
  return response.init?.status ?? 200;
}

/** The mention tags the stored note holds, as the renderer reads them. */
function mentionTags(content: string | undefined) {
  const tags: { id?: unknown; group?: unknown }[] = [];
  for (const node of Markdoc.parse(content ?? "").walk()) {
    if (node.type === "tag" && node.tag === "mention") {
      tags.push({ id: node.attributes.id, group: node.attributes.group });
    }
  }
  return tags;
}

beforeEach(() => {
  vi.clearAllMocks();
  written.content = undefined;
  vi.mocked(requireMobileAuth).mockResolvedValue({
    user: { id: "user-1" },
  } as Awaited<ReturnType<typeof requireMobileAuth>>);
  vi.mocked(requireOrganizationAccess).mockResolvedValue("org-1");
  vi.mocked(requireMobilePermission).mockResolvedValue(undefined);
  vi.mocked(getMobileUserContext).mockResolvedValue(mobileUserContext());
  // The picker offers `user-2` only, whatever is asked.
  vi.mocked(getBookingMentionPickerUserIds).mockImplementation(
    async ({ candidateUserIds }) =>
      (candidateUserIds ?? []).filter((id) => id === "user-2")
  );
});

describe("POST /api/mobile/bookings/:bookingId/activity, forged mentions", () => {
  it("stores a picked mention as one tag (the control)", async () => {
    expect(await post({ content: "Hi @[0] there", mentions: ["user-2"] })).toBe(
      200
    );

    expect(mentionTags(written.content)).toEqual([
      { id: "user-2", group: undefined },
    ]);
    expect(createMentionNotifications).toHaveBeenCalledTimes(1);
  });

  it("stores a typed tag as text: no mention, nobody notified", async () => {
    await post({
      content:
        'Hi {% mention id="user-2" /%} and {% mention group="admins" /%}',
    });

    expect(written.content).toBeDefined();
    expect(mentionTags(written.content)).toEqual([]);
    expect(createMentionNotifications).not.toHaveBeenCalled();
  });

  it("leaves a placeholder with no picked id as text", async () => {
    await post({ content: "Hi @[0] and @[1]", mentions: ["user-2"] });

    expect(mentionTags(written.content)).toEqual([
      { id: "user-2", group: undefined },
    ]);
    expect(written.content).toContain("@[1]");
  });

  it("refuses an id the picker does not offer and writes nothing", async () => {
    expect(await post({ content: "Hi @[0]", mentions: ["user-7"] })).toBe(400);

    expect(written.content).toBeUndefined();
    expect(createMentionNotifications).not.toHaveBeenCalled();
  });

  it("leaves a placeholder the author typed (sent escaped by the phone) as text", async () => {
    await post({ content: "see @\\[0] here", mentions: ["user-2"] });

    expect(mentionTags(written.content)).toEqual([]);
    expect(createMentionNotifications).not.toHaveBeenCalled();
  });
});
