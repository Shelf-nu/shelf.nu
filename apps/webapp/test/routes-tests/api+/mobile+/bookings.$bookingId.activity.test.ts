/**
 * The phone's booking activity: reading comments and writing one with
 * mentions.
 *
 * Asserts the gates the route shares with the web activity and the mobile
 * booking detail (permission, workspace, draft rule, `canSeeBooking`), that
 * the write goes through the web's own `createBookingComment` with the
 * placeholders and ids as sent, and that both answers match the samples the
 * companion reads.
 *
 * @see {@link file://./../../../../app/routes/api+/mobile+/bookings.$bookingId.activity.ts}
 * @see {@link file://./../../../helpers/mobile-mentions-contract.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs, createLoaderArgs } from "@mocks/remix";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { mobileMentionsContract } from "@helpers/mobile-mentions-contract";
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
  createBookingComment,
  getBookingNotes,
} from "~/modules/booking-note/service.server";
import {
  getMentionedPeopleForNotes,
  getUnreadRecordNotificationCount,
} from "~/modules/notification/service.server";
import {
  action,
  loader,
} from "~/routes/api+/mobile+/bookings.$bookingId.activity";
import { HARDCODED_DEFAULT_PREFS } from "~/utils/date-format";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { hasPermission } from "~/utils/permissions/permission.validator.server";

// @vitest-environment node

// why: the module opens a real Prisma client at load; the suite has no
// database. `booking.findFirst` is a spy so the `where` can be asserted.
vi.mock("~/database/db.server", () => ({
  db: { booking: { findFirst: vi.fn() } },
}));

// why: JWT validation, membership and the matrix lookup need a database; the
// caller's context is the variable under test. The rest stays real.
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

// why: the note services write and read the database; their own suites cover
// the placeholder swap and the transaction. Here only what the route hands
// them and what it does with their answer matter.
vi.mock("~/modules/booking-note/service.server", () => ({
  getBookingNotes: vi.fn(),
  createBookingComment: vi.fn(),
}));

// why: database reads covered by the notification service's own suites.
vi.mock("~/modules/notification/service.server", () => ({
  getMentionedPeopleForNotes: vi.fn(),
  getUnreadRecordNotificationCount: vi.fn(),
}));

// why: the matrix lookup reads the database; `canComment` follows its answer.
// why: the reader's date preferences come from their user row; the suite
// has no database, and the sample comment holds no date.
vi.mock("~/utils/date-format.server", () => ({
  resolveUserFormatPrefsById: vi.fn(),
}));

vi.mock("~/utils/permissions/permission.validator.server", () => ({
  hasPermission: vi.fn(),
}));

const CALLER = "user-1";
const SOMEONE_ELSE = "user-9";
const ORG = "org-1";
const BOOKING = "booking-1";

const findFirstMock = vi.mocked(db.booking.findFirst);
const contract = mobileMentionsContract();
/** The names `getMentionedPeopleForNotes` answers for the sample's mention. */
const MENTION_NAMES = { "user-2": "ZZ Reader" };

/** A booking row as the gate selects it. */
function bookingRow(
  custodianUserId: string | null,
  draft: { status?: string; creatorId?: string } = {}
) {
  return {
    id: BOOKING,
    status: draft.status ?? "RESERVED",
    creatorId: draft.creatorId ?? SOMEONE_ELSE,
    custodianUserId,
    custodianTeamMember: null,
  } as never;
}

/** The notes `getBookingNotes` returns for the contract's sample. */
function notesForSample() {
  return contract.bookingActivity.notes.map((note) => ({
    id: note.id,
    content: note.content,
    type: note.type,
    createdAt: new Date(note.createdAt),
    updatedAt: new Date(note.createdAt),
    bookingId: BOOKING,
    userId: note.user?.id ?? null,
    user: note.user,
  }));
}

/** Status and body of a route answer. */
function answerOf(response: unknown) {
  assertIsDataWithResponseInit(response);
  return { status: response.init?.status ?? 200, body: response.data };
}

function get() {
  return loader(
    createLoaderArgs({
      request: new Request(
        `http://localhost/api/mobile/bookings/${BOOKING}/activity?orgId=${ORG}`
      ),
      params: { bookingId: BOOKING },
    })
  );
}

function post(body: Record<string, unknown>) {
  return action(
    createActionArgs({
      request: new Request(
        `http://localhost/api/mobile/bookings/${BOOKING}/activity?orgId=${ORG}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      ),
      params: { bookingId: BOOKING },
    })
  );
}

/** The `where` the booking gate ran with. */
function lastWhere() {
  return findFirstMock.mock.calls.at(-1)?.[0]?.where;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMobileAuth).mockResolvedValue({
    user: { id: CALLER },
  } as Awaited<ReturnType<typeof requireMobileAuth>>);
  vi.mocked(requireOrganizationAccess).mockResolvedValue(ORG);
  vi.mocked(requireMobilePermission).mockResolvedValue(undefined);
  vi.mocked(getMobileUserContext).mockResolvedValue(mobileUserContext());
  vi.mocked(hasPermission).mockResolvedValue(true);
  vi.mocked(getBookingNotes).mockResolvedValue(notesForSample() as never);
  vi.mocked(getMentionedPeopleForNotes).mockResolvedValue({
    names: MENTION_NAMES,
    memberIds: Object.keys(MENTION_NAMES),
  });
  vi.mocked(resolveUserFormatPrefsById).mockResolvedValue(
    HARDCODED_DEFAULT_PREFS
  );
  vi.mocked(getUnreadRecordNotificationCount).mockResolvedValue(
    contract.bookingActivity.unreadMentions
  );
  vi.mocked(createBookingComment).mockResolvedValue({
    id: contract.bookingComment.note.id,
  } as never);
  findFirstMock.mockResolvedValue(bookingRow(SOMEONE_ELSE));
});

describe("GET /api/mobile/bookings/:bookingId/activity", () => {
  it("answers each comment's sanitized text as runs, and the unread count, in the shape the app reads", async () => {
    const { status, body } = answerOf(await get());

    expect(status).toBe(200);
    expect(body).toEqual(contract.bookingActivity);
    expect(getUnreadRecordNotificationCount).toHaveBeenCalledWith({
      userId: CALLER,
      organizationId: ORG,
      record: { bookingId: BOOKING },
    });
  });

  it("asks for bookingNote:read", async () => {
    await get();

    expect(requireMobilePermission).toHaveBeenCalledWith({
      userId: CALLER,
      organizationId: ORG,
      entity: PermissionEntity.bookingNote,
      action: PermissionAction.read,
    });
  });

  it("answers 403 and reads nothing when the permission is refused", async () => {
    vi.mocked(requireMobilePermission).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "You do not have permission",
        label: "Permission",
        status: 403,
      })
    );

    const { status } = answerOf(await get());

    expect(status).toBe(403);
    expect(getBookingNotes).not.toHaveBeenCalled();
  });

  it("reads the booking in the caller's workspace", async () => {
    await get();

    expect(lastWhere()).toEqual({ id: BOOKING, organizationId: ORG });
  });

  it("opens a draft's activity for its custodian, who did not create it", async () => {
    vi.mocked(getMobileUserContext).mockResolvedValue(
      mobileUserContext({ roles: [OrganizationRoles.BASE] })
    );
    findFirstMock.mockResolvedValue(
      bookingRow(CALLER, { status: "DRAFT", creatorId: SOMEONE_ELSE })
    );

    const { status } = answerOf(await get());

    expect(status).toBe(200);
  });

  it("opens a draft's activity for its creator", async () => {
    findFirstMock.mockResolvedValue(
      bookingRow(SOMEONE_ELSE, { status: "DRAFT", creatorId: CALLER })
    );

    const { status } = answerOf(await get());

    expect(status).toBe(200);
  });

  it("refuses a draft to an admin who neither created nor holds it, and reads no notes", async () => {
    findFirstMock.mockResolvedValue(
      bookingRow(SOMEONE_ELSE, { status: "DRAFT", creatorId: "user-8" })
    );

    const { status } = answerOf(await get());

    expect(status).toBe(403);
    expect(getBookingNotes).not.toHaveBeenCalled();
  });

  it("answers 404 for another workspace's booking, and reads no notes", async () => {
    findFirstMock.mockResolvedValue(null);

    const { status } = answerOf(await get());

    expect(status).toBe(404);
    expect(getBookingNotes).not.toHaveBeenCalled();
  });

  it("answers 403 to a Base user with the workspace switches off on someone else's booking", async () => {
    vi.mocked(getMobileUserContext).mockResolvedValue(
      mobileUserContext({ roles: [OrganizationRoles.BASE] })
    );

    const { status } = answerOf(await get());

    expect(status).toBe(403);
    expect(getBookingNotes).not.toHaveBeenCalled();
  });

  it("opens a Base user's own booking", async () => {
    vi.mocked(getMobileUserContext).mockResolvedValue(
      mobileUserContext({ roles: [OrganizationRoles.BASE] })
    );
    findFirstMock.mockResolvedValue(bookingRow(CALLER));

    const { status } = answerOf(await get());

    expect(status).toBe(200);
  });

  it("says the caller may not comment when the matrix refuses bookingNote:create", async () => {
    vi.mocked(hasPermission).mockResolvedValue(false);

    const { body } = answerOf(await get());

    expect(body).toMatchObject({ canComment: false });
    expect(hasPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: PermissionEntity.bookingNote,
        action: PermissionAction.create,
      })
    );
  });
});

describe("POST /api/mobile/bookings/:bookingId/activity", () => {
  it("writes the comment through the web's own service with the placeholders and ids as sent", async () => {
    const { status, body } = answerOf(
      await post({
        content: "Can you check this, @[0]? Also @[1]",
        mentions: ["user-2", "group:admins"],
      })
    );

    expect(status).toBe(200);
    expect(body).toEqual(contract.bookingComment);
    expect(createBookingComment).toHaveBeenCalledWith({
      content: "Can you check this, @[0]? Also @[1]",
      mentionUserIds: ["user-2", "group:admins"],
      userId: CALLER,
      bookingId: BOOKING,
      organizationId: ORG,
    });
  });

  it("asks for bookingNote:create", async () => {
    await post({ content: "Hello there" });

    expect(requireMobilePermission).toHaveBeenCalledWith({
      userId: CALLER,
      organizationId: ORG,
      entity: PermissionEntity.bookingNote,
      action: PermissionAction.create,
    });
  });

  it("strips a typed Markdoc tag, so a comment cannot forge a mention", async () => {
    await post({ content: 'Hi {% mention id="user-2" /%} there' });

    const [{ content }] = vi.mocked(createBookingComment).mock.calls[0];
    expect(content).not.toContain("{%");
    expect(content).not.toContain("%}");
  });

  it("refuses more ids than the web form accepts", async () => {
    const { status } = answerOf(
      await post({
        content: "Hello there",
        mentions: Array.from({ length: 101 }, (_, i) => `user-${i}`),
      })
    );

    expect(status).toBe(400);
    expect(createBookingComment).not.toHaveBeenCalled();
  });

  it("lets a draft's custodian comment, and refuses a draft to anyone else", async () => {
    vi.mocked(getMobileUserContext).mockResolvedValue(
      mobileUserContext({ roles: [OrganizationRoles.BASE] })
    );
    findFirstMock.mockResolvedValue(
      bookingRow(CALLER, { status: "DRAFT", creatorId: SOMEONE_ELSE })
    );
    expect(answerOf(await post({ content: "Hello there" })).status).toBe(200);

    vi.mocked(getMobileUserContext).mockResolvedValue(mobileUserContext());
    findFirstMock.mockResolvedValue(
      bookingRow(SOMEONE_ELSE, { status: "DRAFT", creatorId: "user-8" })
    );
    expect(answerOf(await post({ content: "Hello there" })).status).toBe(403);
    expect(createBookingComment).toHaveBeenCalledTimes(1);
  });

  it("answers 404 and writes nothing for another workspace's booking", async () => {
    findFirstMock.mockResolvedValue(null);

    const { status } = answerOf(await post({ content: "Hello there" }));

    expect(status).toBe(404);
    expect(lastWhere()).toMatchObject({ organizationId: ORG });
    expect(createBookingComment).not.toHaveBeenCalled();
  });

  it("answers 403 and writes nothing for a Base user with the switches off on someone else's booking", async () => {
    vi.mocked(getMobileUserContext).mockResolvedValue(
      mobileUserContext({ roles: [OrganizationRoles.BASE] })
    );

    const { status } = answerOf(await post({ content: "Hello there" }));

    expect(status).toBe(403);
    expect(createBookingComment).not.toHaveBeenCalled();
  });

  it("lets a Base user comment once the workspace shows them every booking", async () => {
    vi.mocked(getMobileUserContext).mockResolvedValue(
      mobileUserContext({
        roles: [OrganizationRoles.BASE],
        workspace: { baseUserCanSeeBookings: true },
      })
    );

    const { status } = answerOf(await post({ content: "Hello there" }));

    expect(status).toBe(200);
    expect(createBookingComment).toHaveBeenCalledTimes(1);
  });
});
