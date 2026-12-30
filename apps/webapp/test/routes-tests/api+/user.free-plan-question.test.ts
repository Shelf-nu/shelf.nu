/**
 * The free plan question's endpoint: it writes only for the signed-in person
 * and refuses incomplete answers.
 *
 * @see {@link file://./../../../app/routes/api+/user.free-plan-question.ts}
 */
// @vitest-environment node
import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordFreePlanQuestion } from "~/modules/free-plan-question/service.server";
import { action } from "~/routes/api+/user.free-plan-question";
import { sendNotification } from "~/utils/emitter/send-notification.server";

// why: storage is covered against a real database in test/db
vi.mock("~/modules/free-plan-question/service.server", () => ({
  recordFreePlanQuestion: vi.fn(),
}));

// why: keep the expected refusals out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    handledClientError: vi.fn(),
  },
}));

// why: a toast goes out through a server-sent event to the person's tab
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

/** Posts a report as the signed-in person. */
async function post(fields: Record<string, string>) {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  const response = await action({
    context: { getSession: () => ({ userId: "user-1" }) },
    request: new Request("http://localhost/api/user/free-plan-question", {
      method: "POST",
      body,
    }),
    params: {},
  } as unknown as ActionFunctionArgs);
  return { status: response.init?.status ?? 200, data: response.data };
}

describe("user.free-plan-question action", () => {
  beforeEach(() => vi.clearAllMocks());

  it("stores the report for the session's user, whatever the form says", async () => {
    const { status, data } = await post({
      intent: "answer",
      afterFirstAsset: "false",
      reason: "look_around",
      userId: "someone-else",
    });

    expect(status).toBe(200);
    expect(data).toMatchObject({ error: null });
    expect(recordFreePlanQuestion).toHaveBeenCalledWith({
      userId: "user-1",
      report: {
        intent: "answer",
        afterFirstAsset: false,
        reason: "look_around",
      },
    });
  });

  it("sends no toast when storing fails", async () => {
    vi.mocked(recordFreePlanQuestion).mockRejectedValueOnce(
      new Error("database is down")
    );

    const { status, data } = await post({
      intent: "shown",
      afterFirstAsset: "true",
    });

    expect(status).toBe(500);
    // The card goes by this field, not by the status.
    expect(data).toMatchObject({ error: { message: expect.any(String) } });
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it("counts a line break as one character, like the counter does", async () => {
    const { status } = await post({
      intent: "answer",
      afterFirstAsset: "true",
      reason: "other",
      detail: `${"x".repeat(298)}\r\nx`,
    });
    expect(status).toBe(200);
  });

  it.each([
    ["an answer without a reason", {}],
    ["an unknown reason", { reason: "because" }],
    ["'Something else' left empty", { reason: "other", detail: "  " }],
    ["a very long text", { reason: "other", detail: "x".repeat(301) }],
  ])("refuses %s", async (_case, fields) => {
    const { status } = await post({
      intent: "answer",
      afterFirstAsset: "true",
      ...fields,
    });

    expect(status).toBe(400);
    expect(recordFreePlanQuestion).not.toHaveBeenCalled();
  });
});
