/**
 * Tests for the flash notice cookie: what the server writes and what the
 * browser accepts back.
 *
 * @see {@link file://./flash-notice.ts}
 */
import { describe, expect, it } from "vitest";
import {
  FLASH_NOTICE_COOKIE,
  flashNoticeApplies,
  readFlashNotice,
  serializeFlashNoticeCookie,
} from "./flash-notice";

// @vitest-environment node

/** The `name=value` part of a `Set-Cookie` value, as a browser sends it back. */
const sentBack = (setCookie: string) => setCookie.split(";")[0];

describe("serializeFlashNoticeCookie", () => {
  it("writes a short-lived cookie the browser can read on every page", () => {
    const header = serializeFlashNoticeCookie(
      { title: "Workspace switched" },
      { secure: false, maxAgeSeconds: 60 }
    );
    const attributes = header.split("; ").slice(1);

    expect(header.startsWith(`${FLASH_NOTICE_COOKIE}=`)).toBe(true);
    expect(attributes).toEqual(["Path=/", "Max-Age=60", "SameSite=Lax"]);
    expect(header).not.toMatch(/HttpOnly/i);
  });

  it("adds Secure when asked to", () => {
    expect(
      serializeFlashNoticeCookie(
        { title: "T" },
        { secure: true, maxAgeSeconds: 60 }
      )
    ).toMatch(/; Secure$/);
  });

  it("keeps characters a cookie value cannot hold", () => {
    const notice = { title: "Workspace switched", message: 'A; B, "C" = D é' };
    const header = serializeFlashNoticeCookie(notice, {
      secure: false,
      maxAgeSeconds: 60,
    });

    expect(sentBack(header)).not.toMatch(/[;,\s"]/);
    expect(readFlashNotice(`other=1; ${sentBack(header)}; more=2`)).toEqual(
      notice
    );
  });
});

describe("a long notice", () => {
  it("is shortened on write, so the reader still accepts it", () => {
    const longName = "ZZ Test Workspace ".repeat(30);
    const header = serializeFlashNoticeCookie(
      { title: "T".repeat(500), message: `You are now in ${longName}.` },
      { secure: false, maxAgeSeconds: 60 }
    );

    const notice = readFlashNotice(sentBack(header));

    expect(notice?.title).toHaveLength(120);
    expect(notice?.title.endsWith("...")).toBe(true);
    expect(
      notice?.message?.startsWith("You are now in ZZ Test Workspace")
    ).toBe(true);
    expect(notice?.message?.length).toBeLessThanOrEqual(300);
    expect(notice?.message?.endsWith("...")).toBe(true);
  });

  it("never splits an emoji where it cuts", () => {
    // 116 single units, then emoji (two units each) across the cut at 117.
    const title = `${"T".repeat(116)}${"\u{1F600}".repeat(10)}`;

    const header = serializeFlashNoticeCookie(
      { title },
      { secure: false, maxAgeSeconds: 60 }
    );

    expect(readFlashNotice(sentBack(header))?.title).toBe(
      `${"T".repeat(116)}...`
    );
  });

  it("keeps a short notice exactly as it was", () => {
    const notice = {
      title: "Workspace switched",
      message: "You are now in A.",
    };
    const header = serializeFlashNoticeCookie(notice, {
      secure: false,
      maxAgeSeconds: 60,
    });

    expect(readFlashNotice(sentBack(header))).toEqual(notice);
  });
});

describe("readFlashNotice", () => {
  const cookieWith = (value: string) => `${FLASH_NOTICE_COOKIE}=${value}`;
  const encoded = (value: unknown) =>
    cookieWith(encodeURIComponent(JSON.stringify(value)));

  it("reads a notice with or without a message", () => {
    expect(readFlashNotice(encoded({ title: "T" }))).toEqual({ title: "T" });
    expect(readFlashNotice(encoded({ title: "T", message: "M" }))).toEqual({
      title: "T",
      message: "M",
    });
  });

  it("reads the user and workspace a notice names", () => {
    expect(
      readFlashNotice(
        encoded({ title: "T", userId: "user-1", organizationId: "org-2" })
      )
    ).toEqual({ title: "T", userId: "user-1", organizationId: "org-2" });
  });

  it("drops anything else in the value", () => {
    expect(
      readFlashNotice(encoded({ title: "T", message: "M", html: "<b>" }))
    ).toEqual({ title: "T", message: "M" });
  });

  it.each([
    ["no cookie", ""],
    ["another cookie only", "a-flash-notice=x"],
    ["an empty value", cookieWith("")],
    ["bad encoding", cookieWith("%E0%A4%A")],
    ["bad JSON", cookieWith("not%20json")],
    ["no title", encoded({ message: "M" })],
    ["an empty title", encoded({ title: "" })],
    ["a title that is not text", encoded({ title: 1 })],
    ["a message that is not text", encoded({ title: "T", message: {} })],
    ["a title that is too long", encoded({ title: "x".repeat(121) })],
    [
      "a message that is too long",
      encoded({ title: "T", message: "x".repeat(301) }),
    ],
    ["a list", encoded(["T"])],
    ["a user id that is not an id", encoded({ title: "T", userId: "a b" })],
    [
      "a workspace id that is not text",
      encoded({ title: "T", organizationId: 2 }),
    ],
  ])("reads %s as no notice", (_case, cookie) => {
    expect(readFlashNotice(cookie)).toBeNull();
  });
});

describe("flashNoticeApplies", () => {
  const current = { userId: "user-1", organizationId: "org-2" };

  it("applies a notice that names nobody", () => {
    expect(flashNoticeApplies({ title: "T" }, current)).toBe(true);
  });

  it("applies a notice for this person and this workspace", () => {
    expect(flashNoticeApplies({ title: "T", ...current }, current)).toBe(true);
  });

  it.each([
    ["another person", { userId: "user-other" }],
    ["another workspace", { organizationId: "org-other" }],
  ])("does not apply a notice about %s", (_case, named) => {
    expect(
      flashNoticeApplies({ title: "T", ...current, ...named }, current)
    ).toBe(false);
  });
});
