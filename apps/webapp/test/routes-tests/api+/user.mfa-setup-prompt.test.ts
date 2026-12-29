// @vitest-environment node
/**
 * The endpoint that stores the answer to the "turn on two-factor" prompt.
 *
 * Pins that it writes only the session's user, accepts only the three
 * answers, and refuses anything but POST. The real service runs against a
 * mocked database.
 *
 * @see {@link file://./../../../app/routes/api+/user.mfa-setup-prompt.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs } from "@mocks/remix";

import { db } from "~/database/db.server";
import { action } from "~/routes/api+/user.mfa-setup-prompt";

// why: the answer is stored on the user row in the database.
vi.mock("~/database/db.server", () => ({
  db: { user: { update: vi.fn() } },
}));

type Result = { init?: { status?: number }; data?: unknown };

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

describe("api/user/mfa-setup-prompt", () => {
  beforeEach(() => {
    vi.mocked(db.user.update)
      .mockReset()
      .mockResolvedValue({} as never);
  });

  it("stores 'Not now' on the session's user, ignoring a user id in the form", async () => {
    const result = await post({ answer: "snooze", userId: "someone-else" });

    expect(result.init?.status).toBeUndefined();
    expect(db.user.update).toHaveBeenCalledTimes(1);
    expect(vi.mocked(db.user.update).mock.calls[0][0]).toMatchObject({
      where: { id: "user-1" },
      data: { mfaPromptSnoozeCount: { increment: 1 } },
    });
  });

  it("stores 'Don't ask again'", async () => {
    await post({ answer: "decline" });

    expect(vi.mocked(db.user.update).mock.calls[0][0]).toMatchObject({
      where: { id: "user-1" },
      data: { mfaPromptDeclinedAt: expect.any(Date) },
    });
  });

  it("refuses an unknown answer without writing", async () => {
    const result = await post({ answer: "forever" });

    expect(result.init?.status).toBe(400);
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it("refuses a method other than POST", async () => {
    const result = await post({ answer: "snooze" }, "PUT");

    expect(result.init?.status).toBe(405);
    expect(db.user.update).not.toHaveBeenCalled();
  });
});
