/**
 * Mobile API route: a booking's comments.
 *
 * Serves the companion's booking comments screen: the comments people wrote on
 * a booking, newest first, a page at a time. Read-only.
 *
 * Who may read them is decided exactly as on the web activity page
 * (`_layout+/bookings.$bookingId.activity.tsx`), in the same order: the
 * `bookingNote: read` permission, then `canSeeBooking` on the loaded booking,
 * and only then are any notes read. A colleague's draft is hidden by the shared
 * draft clause (404), and a booking the caller may not see answers 403, as the
 * booking detail route does.
 *
 * Pages are keyed on `(createdAt, id)`. The cursor the client sends back is
 * opaque to it: base64url JSON of the last comment's `createdAt` and `id`.
 *
 * `booking` names the booking the comments belong to, so the screen can say
 * which booking it is.
 *
 * `mentionNames` maps each user id mentioned in the page's comments to the name
 * to show for it, the one the web activity page shows: someone who left the
 * workspace reads "Former member". A role mention needs no name; the phone
 * labels it from the role in the tag.
 *
 * @see {@link file://./bookings.$bookingId.ts} the booking detail route
 * @see {@link file://./../../../utils/booking-authorization.server.ts} `canSeeBooking`
 * @see {@link file://./../../../../../companion/lib/api/contracts/booking-activity.json}
 */
import { NoteType } from "@prisma/client";
import { data, type LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import { db } from "~/database/db.server";
import {
  assertMobileCanUseBookings,
  getMobileUserContext,
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { bookingDraftVisibilityClause } from "~/modules/booking/draft-visibility";
import { getMentionNamesForNotes } from "~/modules/notification/service.server";
import { USER_NAME_SELECT } from "~/modules/user/fields";
import { canSeeBooking } from "~/utils/booking-authorization.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { getParams } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { resolveUserDisplayName } from "~/utils/user";

/** Comments per page when the client names no `limit`. */
const BOOKING_COMMENTS_PAGE_SIZE = 20;

/** The most comments one page may hold. */
const BOOKING_COMMENTS_MAX_PAGE_SIZE = 50;

/** One comment as the phone receives it. */
export type MobileBookingComment = {
  id: string;
  /** The stored Markdoc source, as written. */
  content: string;
  /** ISO timestamp. */
  createdAt: string;
  /** Null when the author's account was deleted. */
  author: { id: string; name: string } | null;
};

/** The answer of `GET /api/mobile/bookings/:bookingId/activity`. */
export type MobileBookingActivityResponse = {
  /** The booking the comments belong to. */
  booking: { id: string; name: string };
  comments: MobileBookingComment[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
  /** Display name per user id named in a mention tag. */
  mentionNames: Record<string, string>;
};

/** The decoded cursor: the last comment of the previous page. */
const CursorSchema = z.object({
  createdAt: z.string().datetime(),
  id: z.string().min(1),
});

/**
 * Encodes the cursor that follows `comment`.
 *
 * @param comment - The last comment of a page
 * @returns The opaque cursor string
 */
function encodeBookingCommentsCursor(comment: {
  createdAt: Date;
  id: string;
}): string {
  return Buffer.from(
    JSON.stringify({
      createdAt: comment.createdAt.toISOString(),
      id: comment.id,
    })
  ).toString("base64url");
}

/**
 * Decodes a cursor the client sent back.
 *
 * @param cursor - The opaque cursor string
 * @returns The comment the next page starts after
 * @throws {ShelfError} 400 when the cursor is not one this route made
 */
function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    parsed = null;
  }
  const result = CursorSchema.safeParse(parsed);
  if (!result.success) {
    throw new ShelfError({
      cause: null,
      message: "The page cursor is not valid.",
      label: "Booking",
      status: 400,
      shouldBeCaptured: false,
    });
  }
  return { createdAt: new Date(result.data.createdAt), id: result.data.id };
}

/** The query parameters: an optional cursor and page size. */
const QuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).optional(),
});

/**
 * GET /api/mobile/bookings/:bookingId/activity
 *
 * Returns one page of the booking's comments, newest first.
 */
export async function loader({ request, params }: LoaderFunctionArgs) {
  try {
    const { user } = await requireMobileAuth(request);
    const organizationId = await requireOrganizationAccess(request, user.id);

    // Bookings are a TEAM-tier feature, gated like the booking detail route.
    await assertMobileCanUseBookings(organizationId);

    // The web activity page's own gate, checked first as it is there.
    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.bookingNote,
      action: PermissionAction.read,
    });

    const { access } = await getMobileUserContext(user.id, organizationId);

    const { bookingId } = getParams(
      params,
      z.object({ bookingId: z.string().min(1) })
    );

    const searchParams = new URL(request.url).searchParams;
    const query = QuerySchema.safeParse({
      cursor: searchParams.get("cursor") ?? undefined,
      limit: searchParams.get("limit") ?? undefined,
    });
    if (!query.success) {
      throw new ShelfError({
        cause: query.error,
        message: "The page parameters are not valid.",
        label: "Booking",
        status: 400,
        shouldBeCaptured: false,
      });
    }
    const limit = Math.min(
      query.data.limit ?? BOOKING_COMMENTS_PAGE_SIZE,
      BOOKING_COMMENTS_MAX_PAGE_SIZE
    );
    const after = query.data.cursor ? decodeCursor(query.data.cursor) : null;

    const booking = await db.booking.findFirst({
      where: {
        id: bookingId,
        organizationId,
        // A colleague's draft is private to its creator, as on the detail
        // route; the booking override does not widen it.
        AND: [bookingDraftVisibilityClause(user.id)],
      },
      // Exactly what `canSeeBooking` reads (the draft rule's fields and both
      // custody links), plus the id and name the answer names the booking by.
      select: {
        id: true,
        name: true,
        status: true,
        creatorId: true,
        custodianUserId: true,
        custodianTeamMember: { select: { userId: true } },
      },
    });

    if (!booking) {
      return data({ error: { message: "Booking not found" } }, { status: 404 });
    }

    // Gate before any note is read, as the web activity page does.
    if (!canSeeBooking({ access, booking, userId: user.id })) {
      return data(
        { error: { message: "You are not authorized to view this booking" } },
        { status: 403 }
      );
    }

    const rows = await db.bookingNote.findMany({
      where: {
        bookingId,
        booking: { organizationId },
        type: NoteType.COMMENT,
        // Strictly after the cursor in (createdAt desc, id desc) order.
        ...(after
          ? {
              OR: [
                { createdAt: { lt: after.createdAt } },
                { createdAt: after.createdAt, id: { lt: after.id } },
              ],
            }
          : {}),
      },
      // Must match the cursor condition above: createdAt, then id.
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      select: {
        id: true,
        content: true,
        createdAt: true,
        user: { select: { id: true, ...USER_NAME_SELECT } },
      },
    });

    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > limit && last ? encodeBookingCommentsCursor(last) : null;

    const response: MobileBookingActivityResponse = {
      booking: { id: booking.id, name: booking.name },
      comments: page.map((row) => ({
        id: row.id,
        content: row.content,
        createdAt: row.createdAt.toISOString(),
        author: row.user
          ? { id: row.user.id, name: resolveUserDisplayName(row.user) }
          : null,
      })),
      nextCursor,
      // The query above reads comments only, so the type is known.
      mentionNames: await getMentionNamesForNotes({
        organizationId,
        notes: page.map(({ content }) => ({ content, type: NoteType.COMMENT })),
      }),
    };

    return data(response);
  } catch (cause) {
    const reason = makeShelfError(cause);
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
