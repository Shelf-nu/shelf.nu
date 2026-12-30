// @vitest-environment node
/**
 * The endpoint that stores the answer to the "turn on two-factor" prompt.
 *
 * Pins that it writes only the session's user, accepts only the three
 * answers, refuses anything but POST, and redirects only after saving and
 * only to a safe path. The real service runs against a mocked database.
 *
 * @see {@link file://./../../../app/routes/api+/user.mfa-setup-prompt.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs } from "@mocks/remix";

import { db } from "~/database/db.server";
import { action } from "~/routes/api+/user.mfa-setup-prompt";

// why: the answer is stored in the database.
vi.mock("~/database/db.server", () => ({
  db: { accountSetupReminder: { upsert: vi.fn() } },
}));

type Result = { init?: { status?: number }; data?: unknown } | Response;

/** Posts `fields` as user-1. */
async function post(fields: Record<string, string>, method = "POST") {
  const request = new Request("http://localhost/api/user/mfa-setup-prompt", {
    method,
    body: new URLSearchParams(fields),
  });
  return (await action(
    createActionArgs({
      request,
      context: { getSession: () => ({ userId: "user-1" }) } as never,
    })
  )) as Result;
}

/** The status of a `data()` result, undefined for a 200. */
function statusOf(result: Result) {
  return result instanceof Response ? result.status : result.init?.status;
}

const upsert = () => vi.mocked(db.accountSetupReminder.upsert);

describe("api/user/mfa-setup-prompt", () => {
  beforeEach(() => {
    upsert()
      .mockReset()
      .mockResolvedValue({} as never);
  });

  it("stores 'Not now' for the session's user, ignoring a user id in the form", async () => {
    const result = await post({ answer: "snooze", userId: "someone-else" });

    expect(statusOf(result)).toBeUndefined();
    expect(upsert()).toHaveBeenCalledTimes(1);
    expect(upsert().mock.calls[0][0]).toMatchObject({
      where: { userId_kind: { userId: "user-1", kind: "TWO_FACTOR" } },
      update: { snoozeCount: { increment: 1 } },
    });
  });

  it("stores 'Don't ask again'", async () => {
    await post({ answer: "decline" });

    expect(upsert().mock.calls[0][0]).toMatchObject({
      where: { userId_kind: { userId: "user-1", kind: "TWO_FACTOR" } },
      update: { declinedAt: expect.any(Date) },
    });
  });

  it("redirects to redirectTo once the answer is saved", async () => {
    let saved = false;
    upsert().mockImplementation((async () => {
      saved = true;
      return {};
    }) as never);

    const result = await post({ answer: "snooze", redirectTo: "/assets" });

    expect(saved).toBe(true);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("Location")).toBe("/assets");
    expect((result as Response).headers.get("Set-Cookie")).toMatch(
      /^account-setup-reminder=/
    );
  });

  it("sets the reminder cookie on a plain answer too", async () => {
    const result = (await post({ answer: "snooze" })) as {
      init?: { headers?: [string, string][] };
    };

    expect(result.init?.headers).toEqual([
      ["Set-Cookie", expect.stringMatching(/^account-setup-reminder=/)],
    ]);
  });

  it("never redirects off the site", async () => {
    const result = (await post({
      answer: "snooze",
      redirectTo: "https://evil.example/phish",
    })) as Response;

    expect(result.headers.get("Location")).toBe("/");
  });

  it("does not redirect when the save fails, so the page can offer a retry", async () => {
    upsert().mockRejectedValue(new Error("db down"));

    const result = await post({ answer: "snooze", redirectTo: "/assets" });

    expect(result).not.toBeInstanceOf(Response);
    expect(statusOf(result)).toBe(500);
  });

  it("refuses an unknown answer without writing", async () => {
    const result = await post({ answer: "forever" });

    expect(statusOf(result)).toBe(400);
    expect(upsert()).not.toHaveBeenCalled();
  });

  it("refuses a method other than POST", async () => {
    const result = await post({ answer: "snooze" }, "PUT");

    expect(statusOf(result)).toBe(405);
    expect(upsert()).not.toHaveBeenCalled();
  });
});
