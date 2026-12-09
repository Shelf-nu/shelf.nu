/**
 * Tests for the link to one booking comment: the shape the push, the email,
 * the inbox and the phone app all build.
 *
 * @see {@link file://./comment-link.ts}
 */
import { describe, expect, it } from "vitest";
import {
  BOOKING_COMMENT_PARAM,
  bookingCommentAnchorId,
  bookingCommentPath,
} from "./comment-link";

// @vitest-environment node

describe("bookingCommentPath", () => {
  it("opens the booking's activity on the comment", () => {
    expect(bookingCommentPath({ bookingId: "b-1", noteId: "n-1" })).toBe(
      "/bookings/b-1/activity?comment=n-1"
    );
  });

  it("names the workspace only for a link from outside the app", () => {
    expect(
      bookingCommentPath({
        bookingId: "b-1",
        noteId: "n-1",
        organizationId: "o-1",
      })
    ).toBe("/bookings/b-1/activity?comment=n-1&orgId=o-1");
  });

  it("matches the anchor id the activity list gives the comment", () => {
    expect(BOOKING_COMMENT_PARAM).toBe("comment");
    expect(bookingCommentAnchorId("n-1")).toBe("comment-n-1");
  });
});
