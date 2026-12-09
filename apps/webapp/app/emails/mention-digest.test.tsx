/**
 * Rendering tests for the mention email: the footer that says why it was
 * sent and links to the switch, the workspace-carrying link, and that a
 * comment is text and never markup.
 *
 * @see {@link file://./mention-digest.tsx}
 */
import { describe, expect, it } from "vitest";
import {
  MENTION_EMAIL_SETTINGS_URL,
  mentionEmailBookingUrl,
  mentionEmailHtml,
  mentionEmailSubject,
  mentionEmailText,
} from "./mention-digest";
import type { MentionEmailProps } from "./mention-digest";

// @vitest-environment node

const props: MentionEmailProps = {
  greetingName: "Sam",
  recipientEmail: "sam@example.com",
  workspaceName: "ZZ Workspace",
  organizationId: "org-1",
  bookingId: "booking-1",
  bookingName: "ZZ Shoot day",
  comments: [{ authorName: "Robin Example", text: "@Sam please check" }],
  customEmailFooter: null,
};

describe("mention email", () => {
  it("says why it was sent and links to the switch, in both bodies", async () => {
    const reason =
      'because someone mentioned you in a comment in the workspace "ZZ Workspace"';
    const text = mentionEmailText(props);
    const html = await mentionEmailHtml(props);

    expect(MENTION_EMAIL_SETTINGS_URL).toBe(
      "http://localhost:3000/account-details/notifications"
    );
    expect(text).toContain(`This email was sent to sam@example.com ${reason}`);
    expect(text).toContain(
      `You can turn these emails off in your notification settings: ${MENTION_EMAIL_SETTINGS_URL}`
    );
    expect(html).toContain("because someone mentioned you in a comment");
    expect(html).toContain(`href="${MENTION_EMAIL_SETTINGS_URL}"`);
  });

  it("opens the booking's activity in its workspace", () => {
    expect(mentionEmailBookingUrl(props)).toBe(
      "http://localhost:3000/bookings/booking-1/activity?orgId=org-1"
    );
    expect(mentionEmailText(props)).toContain(mentionEmailBookingUrl(props));
  });

  it("greets by name and names the booking in the subject", () => {
    expect(mentionEmailText(props).startsWith("Hey Sam,")).toBe(true);
    expect(mentionEmailText({ ...props, greetingName: null })).toMatch(/^Hey,/);
    expect(mentionEmailSubject("ZZ Shoot day")).toBe(
      "💬 You were mentioned (ZZ Shoot day) - shelf.nu"
    );
  });

  it("escapes a comment in the HTML body instead of rendering it", async () => {
    const html = await mentionEmailHtml({
      ...props,
      comments: [
        { authorName: "Robin", text: '<img src=x onerror="alert(1)">' },
      ],
    });

    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
  });

  it("names the group when every comment reached the reader through it", () => {
    const text = mentionEmailText({
      ...props,
      comments: [
        {
          authorName: "Robin",
          text: "@Admins please check",
          groupName: "Admins",
        },
      ],
    });

    expect(text).toContain("Admins were mentioned in a comment on the booking");
  });

  it("says you when any comment named the reader", () => {
    const text = mentionEmailText({
      ...props,
      comments: [
        { authorName: "Robin", text: "@Admins check", groupName: "Admins" },
        { authorName: "Robin", text: "@Sam check", groupName: null },
      ],
    });

    expect(text).toContain("You were mentioned in 2 comments");
  });
});
