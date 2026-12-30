// @vitest-environment node
/**
 * `api/updates`: the Updates list loader and the read / engagement intents.
 *
 * The route validates each intent and hands it to the source service, which
 * picks the website feed or the `Update` table. These cases pin what reaches
 * the service (ids de-duplicated, the member's announcement role) and that a
 * malformed request is a 400 that reaches no service at all.
 *
 * @see {@link file://./../../../app/routes/api+/updates.tsx}
 */
import { permissionContext } from "@helpers/role-access";
import {
  createDataMock,
  getResponseData,
  getResponseStatus,
} from "@helpers/remix-responses";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  listUpdatesForUser,
  markAllUpdatesReadForUser,
  markUpdateReadForUser,
  trackUpdateClickForSource,
  trackUpdateViewsForSource,
} from "~/modules/update/source.server";
import { requirePermission } from "~/utils/roles.server";

// why: lets the tests read the status and body of the responses the route
// returns or throws, as plain `Response` objects.
vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  return { ...actual, data: createDataMock() };
});

// why: the RBAC gate is not under test; it resolves to a BASE member so the
// role the route forwards is visible.
vi.mock("~/utils/roles.server", () => ({ requirePermission: vi.fn() }));

// why: the source service (feed or database) has its own tests; here only
// the calls the route makes into it matter.
vi.mock("~/modules/update/source.server", () => ({
  listUpdatesForUser: vi.fn(),
  markAllUpdatesReadForUser: vi.fn(),
  markUpdateReadForUser: vi.fn(),
  trackUpdateClickForSource: vi.fn(),
  trackUpdateViewsForSource: vi.fn(),
}));

import { action, loader } from "~/routes/api+/updates";

const USER_ID = "user-1";
const UPDATE_ID = "https://example.com/updates/test-item";

/** Loader/action args for a request with this form body (none for GET). */
function routeArgs(form?: Record<string, string>) {
  const request = form
    ? new Request("https://app.shelf.nu/api/updates", {
        method: "POST",
        body: new URLSearchParams(form),
      })
    : new Request("https://app.shelf.nu/api/updates");
  return {
    request,
    params: {},
    context: { getSession: () => ({ userId: USER_ID }) },
  } as unknown as Parameters<typeof action>[0];
}

/** Runs the action and returns its response, whether returned or thrown. */
async function runAction(form: Record<string, string>) {
  try {
    return await action(routeArgs(form));
  } catch (thrown) {
    return thrown;
  }
}

/** Asserts that no source service function was called. */
function expectNoServiceCalls() {
  expect(markUpdateReadForUser).not.toHaveBeenCalled();
  expect(markAllUpdatesReadForUser).not.toHaveBeenCalled();
  expect(trackUpdateClickForSource).not.toHaveBeenCalled();
  expect(trackUpdateViewsForSource).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requirePermission).mockResolvedValue(
    permissionContext({ roles: ["BASE"] }) as never
  );
});

describe("updates action: rejected requests", () => {
  it.each([
    ["markAsRead with no updateId", { intent: "markAsRead" }],
    [
      "markAsRead with an empty updateId",
      { intent: "markAsRead", updateId: "" },
    ],
    ["an unknown intent", { intent: "deleteEverything", updateId: UPDATE_ID }],
    ["trackViews with only a comma", { intent: "trackViews", updateIds: "," }],
    [
      "trackViews with 101 distinct ids",
      {
        intent: "trackViews",
        updateIds: Array.from({ length: 101 }, (_, i) => `id-${i}`).join(","),
      },
    ],
    [
      "markAsRead with an id over 2048 characters",
      { intent: "markAsRead", updateId: "x".repeat(2049) },
    ],
  ])("answers 400 for %s", async (_label, form) => {
    const response = await runAction(form);

    expect(getResponseStatus(response)).toBe(400);
    expectNoServiceCalls();
  });
});

describe("updates action: accepted intents", () => {
  it("trackViews drops repeated ids", async () => {
    const response = await runAction({
      intent: "trackViews",
      updateIds: "a,b,a",
    });

    expect(getResponseStatus(response)).toBe(200);
    expect(trackUpdateViewsForSource).toHaveBeenCalledWith(["a", "b"]);
  });

  it("trackViews accepts exactly 100 ids once repeats are dropped", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `id-${i}`);

    const response = await runAction({
      intent: "trackViews",
      updateIds: [...ids, ...ids].join(","),
    });

    expect(getResponseStatus(response)).toBe(200);
    expect(trackUpdateViewsForSource).toHaveBeenCalledWith(ids);
  });

  it("markAsRead marks the update read with the member's role", async () => {
    const response = await runAction({
      intent: "markAsRead",
      updateId: UPDATE_ID,
    });

    expect(getResponseStatus(response)).toBe(200);
    expect(await getResponseData(response)).toEqual({
      error: null,
      success: true,
    });
    expect(markUpdateReadForUser).toHaveBeenCalledWith({
      userId: USER_ID,
      userRole: "BASE",
      updateId: UPDATE_ID,
    });
    expect(trackUpdateClickForSource).not.toHaveBeenCalled();
  });

  it("clickUpdate marks the update read and counts the click", async () => {
    const response = await runAction({
      intent: "clickUpdate",
      updateId: UPDATE_ID,
    });

    expect(getResponseStatus(response)).toBe(200);
    expect(markUpdateReadForUser).toHaveBeenCalledWith({
      userId: USER_ID,
      userRole: "BASE",
      updateId: UPDATE_ID,
    });
    expect(trackUpdateClickForSource).toHaveBeenCalledWith(UPDATE_ID);
  });

  it("markAllAsRead marks every visible update read for the member's role", async () => {
    const response = await runAction({ intent: "markAllAsRead" });

    expect(getResponseStatus(response)).toBe(200);
    expect(markAllUpdatesReadForUser).toHaveBeenCalledWith({
      userId: USER_ID,
      userRole: "BASE",
    });
  });
});

describe("updates loader", () => {
  it("returns the member's updates with Markdown parsed", async () => {
    const publishDate = new Date("2026-12-01T00:00:00.000Z");
    vi.mocked(listUpdatesForUser).mockResolvedValue([
      {
        id: UPDATE_ID,
        title: "ZZ Test Update",
        content: "Some **bold** text",
        url: "https://example.com/learn",
        imageUrl: null,
        publishDate,
        isRead: false,
        showTime: false,
      },
    ]);

    const response = await loader(routeArgs());

    expect(getResponseStatus(response)).toBe(200);
    expect(listUpdatesForUser).toHaveBeenCalledWith({
      userId: USER_ID,
      userRole: "BASE",
    });

    const body = await getResponseData<{
      error: null;
      updates: Record<string, unknown>[];
    }>(response);
    expect(body.error).toBeNull();
    expect(body.updates).toHaveLength(1);
    expect(body.updates[0]).toMatchObject({
      id: UPDATE_ID,
      title: "ZZ Test Update",
      url: "https://example.com/learn",
      imageUrl: null,
      publishDate: publishDate.toISOString(),
      isRead: false,
      showTime: false,
    });
    // The Markdown is sent as a parsed tree, not the raw string.
    expect(body.updates[0].content).not.toBe("Some **bold** text");
    expect(typeof body.updates[0].content).toBe("object");
  });
});
